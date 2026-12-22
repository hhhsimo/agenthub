import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { clientCount } from "../bus.js";
import { env, loadConfig } from "../config.js";
import { IS_MAC, IS_WIN } from "../platform.js";
import { findProjectFor, slugify } from "../projects.js";
import { registerDriver } from "../sessions/manager.js";
import type { Session } from "../types.js";
import { capturePane, listClients, listPanes, MUX_NAME, paneRunsClaude, processTable, tmuxAvailable, type Pane } from "./tmux.js";
import { closeDeadTerminalWindows } from "../terminalApp.js";
import { TmuxSession, tmuxInfo } from "./tmuxSession.js";
import { transcriptDirFor, transcriptEntrypoint, transcriptsFor } from "./transcript.js";
import { allSessions } from "../store.js";
import { tr } from "../i18n.js";

/**
 * Suivi des sessions Claude Code lancées à la main dans tmux.
 *  - scan des panes tmux toutes les 3 s (process "claude" dans le pane) ;
 *  - hooks Claude Code → socket Unix data/hooks.sock (statuts précis + permissions) ;
 *  - lien pane ↔ session Claude mémorisé dans data/tmux-panes.json.
 */

/** Socket Unix, ou canal nommé sous Windows (propre à ce dossier de données et à cet utilisateur). */
export const HOOK_SOCKET = IS_WIN
  ? `\\\\.\\pipe\\agenthub-hooks-${createHash("sha256").update(`${os.userInfo().username}|${env.dataDir}`).digest("hex").slice(0, 16)}`
  : path.join(env.dataDir, "hooks.sock");
const PANES_FILE = path.join(env.dataDir, "tmux-panes.json");

const byClaudeId = new Map<string, TmuxSession>();
/** paneId → claudeSessionId (dernier connu) */
let paneMap: Record<string, string> = {};

type Log = { info: (m: string) => void; warn: (m: string) => void };
let log: Log = console;

function savePaneMap() {
  try {
    fs.writeFileSync(PANES_FILE, JSON.stringify(paneMap, null, 2));
  } catch {
    /* ignoré */
  }
}

function hubId(claudeSessionId: string) {
  return `tmux-${claudeSessionId}`;
}

/** Crée (ou retrouve) la TmuxSession d'une conversation Claude dans un pane. */
function ensureSession(claudeSessionId: string, pane: { paneId: string; target?: string }, cwd: string, transcriptPath?: string): TmuxSession {
  let s = byClaudeId.get(claudeSessionId);
  // Le pane faisait tourner une autre conversation (/clear, /resume…) → l'ancienne est terminée.
  const previous = paneMap[pane.paneId];
  if (previous && previous !== claudeSessionId) byClaudeId.get(previous)?.setDone("closed");
  if (paneMap[pane.paneId] !== claudeSessionId) {
    paneMap[pane.paneId] = claudeSessionId;
    savePaneMap();
  }
  const file = transcriptPath ?? path.join(transcriptDirFor(cwd), `${claudeSessionId}.jsonl`);
  if (s) {
    if (s.paneId !== pane.paneId || s.session.status === "done") s.revive(pane.paneId, pane.target ?? s.session.tmux?.target ?? pane.paneId);
    if (pane.target) s.updateTarget(pane.target);
    s.attachTranscript(file);
    return s;
  }
  const project = findProjectFor(cwd);
  const now = new Date().toISOString();
  const session: Session = {
    id: hubId(claudeSessionId),
    source: "tmux",
    claudeSessionId,
    projectId: project?.id ?? slugify(path.basename(cwd)),
    projectPath: cwd,
    title: `(tmux) ${path.basename(cwd)}`,
    status: "waiting_input",
    permissionMode: "default",
    createdAt: now,
    updatedAt: now,
    pendingRequests: [],
    lastSeq: 0,
    stats: { turns: 0, costUsd: 0 },
    tmux: tmuxInfo(pane.target ?? pane.paneId),
  };
  s = new TmuxSession(session, pane.paneId);
  s.attachTranscript(file);
  try {
    session.createdAt = fs.statSync(file).birthtime.toISOString();
  } catch {
    /* transcript pas encore créé */
  }
  session.status = s.inferStatusFromTranscript();
  byClaudeId.set(claudeSessionId, s);
  registerDriver(s, true);
  log.info(`tmux : session suivie ${claudeSessionId} (pane ${pane.target ?? pane.paneId}, ${cwd})`);
  return s;
}

/* ---------- fenêtres Terminal des sessions tmux ---------- */

/** Nom de session tmux → ttys des onglets Terminal qui l'ont affichée (pour fermer les fenêtres mortes ensuite). */
const windowTtys = new Map<string, Set<string>>();

TmuxSession.onDone = (s) => {
  const name = (s.session.tmux?.target ?? "").split(":")[0];
  const ttys = [...(windowTtys.get(name) ?? [])];
  windowTtys.delete(name);
  if (!ttys.length || !IS_MAC) return;
  // Le client tmux met un instant à se terminer : plusieurs essais.
  for (const ms of [800, 2500, 6000]) {
    setTimeout(() => void closeDeadTerminalWindows(ttys), ms).unref();
  }
};

/* ---------- scan périodique ---------- */

async function rememberClients() {
  for (const [name, ttys] of await listClients()) {
    const set = windowTtys.get(name) ?? new Set<string>();
    for (const t of ttys) set.add(t);
    windowTtys.set(name, set);
  }
}
TmuxSession.onBeforeClose = rememberClients;

async function scan() {
  await rememberClients();
  const panes = await listPanes();
  const procs = panes.length ? await processTable() : new Map();
  const claudePanes = new Map<string, Pane>();
  for (const p of panes) if (paneRunsClaude(p, procs)) claudePanes.set(p.paneId, p);

  // Sessions suivies dont le pane a disparu ou ne fait plus tourner claude.
  for (const s of byClaudeId.values()) {
    if (s.session.status === "done") continue;
    const pane = claudePanes.get(s.paneId);
    if (!pane && Date.now() - s.launchedAt < 15_000) continue; // lancée par le hub, claude démarre
    if (!pane || paneMap[s.paneId] !== s.claudeSessionId) s.setDone("process_exit");
    else {
      s.updateTarget(pane.target);
      await s.reconcile(); // statut resté faux faute de hook (Échap dans un dialogue, tour coupé…)
    }
  }

  // Panes claude pas encore associés : lien mémorisé, sinon transcript le plus récent du cwd.
  const claimed = new Set([...byClaudeId.values()].filter((s) => s.session.status !== "done").map((s) => s.claudeSessionId));
  for (const pane of claudePanes.values()) {
    const known = paneMap[pane.paneId];
    const current = known ? byClaudeId.get(known) : undefined;
    if (current && current.session.status !== "done") continue;
    // Lien mémorisé (hook SessionStart) : valable même si claude n'a pas encore écrit son transcript.
    let claudeId = known && !claimed.has(known) ? known : undefined;
    if (!claudeId) {
      // Secours : transcript le plus récent du cwd, écrit par le terminal (jamais une session SDK du hub).
      const sdkIds = new Set(allSessions().filter((x) => x.source === "sdk").map((x) => x.claudeSessionId));
      claudeId = transcriptsFor(pane.currentPath).find(
        (t) => !claimed.has(t.sessionId) && !sdkIds.has(t.sessionId) && !transcriptEntrypoint(t.file)?.startsWith("sdk"),
      )?.sessionId;
    }
    if (!claudeId) continue; // claude vient de démarrer, pas encore de transcript : le hook SessionStart le dira
    claimed.add(claudeId);
    const s = ensureSession(claudeId, pane, pane.currentPath);
    if (s.session.status !== "waiting_permission") {
      const screen = await capturePane(pane.paneId);
      if (/Do you want to (proceed|make this edit|create)|❯\s*1\.\s*Yes/.test(screen)) s.setStatus("waiting_permission");
    }
  }
}

/* ---------- socket des hooks ---------- */

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      data += c;
      if (data.length > 2 * 1024 * 1024) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function handleHook(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? "/", "http://hub");
  const m = url.pathname.match(/^\/hooks\/([A-Za-z]+)$/);
  if (req.method !== "POST" || !m) {
    res.writeHead(404).end();
    return;
  }
  const event = m[1];
  const paneId = url.searchParams.get("pane") ?? "";
  let input: any = {};
  try {
    input = JSON.parse(await readBody(req));
  } catch {
    res.writeHead(400).end();
    return;
  }
  const claudeId = typeof input.session_id === "string" ? input.session_id : "";
  if (!paneId.startsWith("%") || !claudeId) {
    res.writeHead(204).end();
    return;
  }
  const pane = (await listPanes()).find((p) => p.paneId === paneId);
  const cwd = typeof input.cwd === "string" ? input.cwd : (pane?.currentPath ?? process.cwd());
  const s = ensureSession(claudeId, { paneId, target: pane?.target }, cwd, input.transcript_path);

  if (event === "PermissionRequest") {
    // Personne sur le hub → on rend la main tout de suite au terminal.
    const waitSec = clientCount() > 0 ? loadConfig().tmuxPermissionWaitSec : 0;
    let finished = false;
    const pending = s.holdPermission(input, waitSec);
    const heldId = s.lastHeldId();
    res.on("close", () => {
      if (!finished && heldId) s.abandon(heldId); // hook tué : réponse donnée dans le terminal
    });
    const decision = await pending;
    finished = true;
    if (decision) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(decision));
    else res.writeHead(204).end();
    return;
  }
  s.onHookEvent(event, input);
  res.writeHead(204).end();
}

let server: http.Server | undefined;

export async function startTmuxMonitor(logger: Log) {
  log = logger;
  if (!loadConfig().tmuxEnabled) {
    log.info(tr`tmux : suivi désactivé (config tmuxEnabled = false)`);
    return;
  }
  if (!(await tmuxAvailable())) {
    log.warn(tr`tmux : introuvable, suivi des sessions manuelles désactivé (brew install tmux)`);
    return;
  }
  try {
    paneMap = JSON.parse(fs.readFileSync(PANES_FILE, "utf8"));
  } catch {
    paneMap = {};
  }
  try {
    fs.unlinkSync(HOOK_SOCKET);
  } catch {
    /* absent */
  }
  server = http.createServer((req, res) => {
    handleHook(req, res).catch((e) => {
      log.warn(`hook : ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 10_000;
  await new Promise<void>((resolve) => server!.listen(HOOK_SOCKET, resolve));
  if (!IS_WIN) fs.chmodSync(HOOK_SOCKET, 0o600);
  log.info(tr`terminaux pilotables : ${MUX_NAME}, hooks sur ${HOOK_SOCKET}`);

  const loop = async () => {
    try {
      await scan();
    } catch (e) {
      log.warn(`tmux scan : ${(e as Error).message}`);
    }
    setTimeout(loop, 3000).unref();
  };
  void loop();
}

export function stopTmuxMonitor() {
  for (const s of byClaudeId.values()) s.releaseAll("terminal");
  server?.close();
  try {
    fs.unlinkSync(HOOK_SOCKET);
  } catch {
    /* absent */
  }
}

/* ---------- utilisé par le lancement depuis le hub (launch.ts) ---------- */

export function monitorRunning(): boolean {
  return !!server;
}

/** Enregistre tout de suite une session que le hub vient de lancer dans tmux. */
export function trackLaunched(claudeSessionId: string, pane: { paneId: string; target: string }, cwd: string): TmuxSession {
  const s = ensureSession(claudeSessionId, pane, cwd);
  s.launchedAt = Date.now();
  return s;
}

/** Session tmux vivante (non terminée) pour cette conversation Claude, s'il y en a une. */
export function liveTmuxSession(claudeSessionId: string): TmuxSession | undefined {
  const s = byClaudeId.get(claudeSessionId);
  return s && s.session.status !== "done" ? s : undefined;
}

export function tmuxSessionByHubId(id: string): TmuxSession | undefined {
  for (const s of byClaudeId.values()) if (s.session.id === id) return s;
  return undefined;
}
