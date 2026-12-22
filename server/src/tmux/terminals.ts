import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { IS_WIN } from "../platform.js";
import { findProjectFor, slugify } from "../projects.js";
import { registerDriver } from "../sessions/manager.js";
import { allSessions, saveSessionsNow } from "../store.js";
import { ApiError, type PendingRequest, type Session, type SessionStatus } from "../types.js";
import { liveTmuxSession } from "./monitor.js";
import { paneTtys, processTable, ptyPids } from "./tmux.js";
import { TmuxSession } from "./tmuxSession.js";
import { transcriptDirFor } from "./transcript.js";
import { tr } from "../i18n.js";

/**
 * §7 ter.3 — sessions `claude` ouvertes à la main dans un onglet Terminal, hors tmux : lecture seule.
 * Source : fichiers d'état de Claude Code (~/.claude/sessions/<pid>.json : sessionId, cwd, status…).
 */

const run = promisify(execFile);
const STATE_DIR = path.join(os.homedir(), ".claude", "sessions");

type StateFile = {
  pid: number;
  sessionId: string;
  cwd: string;
  kind?: string;
  entrypoint?: string;
  procStart?: string;
  status?: string;
  waitingFor?: string;
  name?: string;
  nameSource?: string;
};

const readOnly = () => new ApiError(501, "not_supported", tr`Session ouverte dans un Terminal hors tmux : lecture seule depuis le hub`);

class TerminalSession extends TmuxSession {
  constructor(
    session: Session,
    public pid: number,
  ) {
    super(session, "");
  }
  async send(): Promise<{ queued: boolean }> {
    throw readOnly();
  }
  async interrupt(): Promise<void> {
    throw readOnly();
  }
  async setPermissionMode(): Promise<void> {
    throw readOnly();
  }
  async close(): Promise<void> {
    throw readOnly();
  }
  async screen(): Promise<never> {
    throw readOnly();
  }
  async keys(): Promise<void> {
    throw readOnly();
  }
  resolveRequest(): PendingRequest {
    throw readOnly();
  }
}

const byPid = new Map<number, TerminalSession>();
/** Toutes les sessions vues pendant cette exécution, même terminées : une reprise (claude --resume) réutilise l'objet. */
const byClaude = new Map<string, TerminalSession>();

function mapStatus(st: StateFile): SessionStatus {
  if (st.status === "busy") return "running";
  if (st.status === "waiting") return /permission|approv|allow|confirm/i.test(st.waitingFor ?? "") ? "waiting_permission" : "waiting_input";
  return "waiting_input";
}

function readStates(): StateFile[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(STATE_DIR).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  const out: StateFile[] = [];
  for (const f of files) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(STATE_DIR, f), "utf8")) as StateFile;
      if (typeof st.pid === "number" && typeof st.sessionId === "string" && typeof st.cwd === "string" && st.kind === "interactive") {
        if (!st.entrypoint?.startsWith("sdk")) out.push(st);
      }
    } catch {
      /* fichier en cours d'écriture */
    }
  }
  return out;
}

/** Windows : pid vivant (test gratuit), et bien Claude Code (vérifié une seule fois par pid : tasklist est lent). */
const winKnown = new Map<number, boolean>();
async function isClaudeWindows(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") {
      winKnown.delete(pid);
      return false;
    }
  }
  if (!winKnown.has(pid)) {
    const { stdout } = await run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true }).catch(() => ({ stdout: "" }));
    winKnown.set(pid, /^"(claude|node|bun)\.exe"/im.test(stdout));
  }
  return winKnown.get(pid)!;
}

/** pid → { tty, lstart } pour les process vivants (lstart au format de procStart : anglais, UTC). */
async function liveProcs(pids: number[]): Promise<Map<number, { tty: string; lstart: string }>> {
  const map = new Map<number, { tty: string; lstart: string }>();
  if (!pids.length) return map;
  if (IS_WIN) {
    for (const pid of pids) if (await isClaudeWindows(pid)) map.set(pid, { tty: "", lstart: "" });
    return map;
  }
  try {
    const { stdout } = await run("ps", ["-o", "pid=,tty=,lstart=", "-p", pids.join(",")], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    for (const line of stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
      if (m) map.set(Number(m[1]), { tty: m[2], lstart: m[3].replace(/\s+/g, " ").trim() });
    }
  } catch {
    /* ps renvoie 1 si aucun pid n'existe */
  }
  return map;
}

/** Nom de l'application qui héberge le process (ex. "Terminal", "iTerm2"), en remontant les parents. */
async function hostApp(pid: number): Promise<string | undefined> {
  if (IS_WIN) return undefined;
  const procs = await processTable();
  let cur = procs.get(pid);
  for (let i = 0; cur && i < 12; i++) {
    const m = cur.comm.match(/\/([^/]+)\.app\/Contents\/MacOS\//);
    if (m) return m[1];
    cur = procs.get(cur.ppid);
  }
  return undefined;
}

function newSession(st: StateFile, tty: string | undefined, app: string | undefined): TerminalSession {
  const project = findProjectFor(st.cwd);
  const now = new Date().toISOString();
  const session: Session = {
    id: `term-${st.sessionId}`,
    source: "terminal",
    claudeSessionId: st.sessionId,
    projectId: project?.id ?? slugify(path.basename(st.cwd) || "home"),
    projectPath: st.cwd,
    title: st.name && st.nameSource && st.nameSource !== "derived" ? st.name.slice(0, 80) : `(terminal) ${path.basename(st.cwd) || "~"}`,
    status: mapStatus(st),
    permissionMode: "default",
    createdAt: now,
    updatedAt: now,
    pendingRequests: [],
    lastSeq: 0,
    stats: { turns: 0, costUsd: 0 },
    terminal: { pid: st.pid, ...(tty ? { tty } : {}), ...(app ? { app } : {}) },
  };
  const file = path.join(transcriptDirFor(st.cwd), `${st.sessionId}.jsonl`);
  const s = new TerminalSession(session, st.pid);
  s.attachTranscript(file);
  try {
    session.createdAt = fs.statSync(file).birthtime.toISOString();
  } catch {
    /* pas encore de transcript */
  }
  session.status = mapStatus(st);
  registerDriver(s, true);
  return s;
}

async function scan() {
  const states = readStates();
  const procs = await liveProcs(states.map((s) => s.pid));
  const inTmux = await paneTtys();
  const inPty = ptyPids();
  const seen = new Set<number>();
  for (const st of states) {
    const p = procs.get(st.pid);
    if (!p) continue; // process terminé (fichier d'état orphelin)
    if (st.procStart && p.lstart && st.procStart.replace(/\s+/g, " ") !== p.lstart) continue; // pid réutilisé
    const tty = p.tty && p.tty !== "??" ? p.tty : undefined;
    if ((tty && inTmux.has(`/dev/${tty}`)) || inPty.has(st.pid) || liveTmuxSession(st.sessionId)) continue; // terminal pilotable : suivi par monitor.ts
    seen.add(st.pid);
    let s = byPid.get(st.pid);
    if (s && s.claudeSessionId !== st.sessionId) {
      s.setDone("closed"); // /clear ou /resume dans le même terminal
      s = undefined;
    }
    if (!s) {
      const app = await hostApp(st.pid);
      s = byClaude.get(st.sessionId);
      if (s) {
        // Même conversation rouverte dans un terminal : on garde l'historique déjà lu.
        s.pid = st.pid;
        s.session.terminal = { pid: st.pid, ...(tty ? { tty } : {}), ...(app ? { app } : {}) };
        s.resumeTail();
      } else {
        s = newSession(st, tty, app);
        byClaude.set(st.sessionId, s);
      }
      byPid.set(st.pid, s);
    }
    const status = mapStatus(st);
    if (s.session.status !== status) {
      s.pokeTranscript();
      s.setStatus(status);
    }
  }
  for (const [pid, s] of byPid) {
    if (seen.has(pid)) continue;
    s.setDone("process_exit");
    byPid.delete(pid);
  }
}

type Log = { info: (m: string) => void; warn: (m: string) => void };

export function startTerminalWatcher(log: Log) {
  // Les sessions Terminal d'une exécution précédente : process inconnus → done (le scan les rouvre si elles tournent encore).
  for (const s of allSessions()) if (s.source === "terminal" && s.status !== "done") s.status = "done";
  saveSessionsNow();
  const loop = async () => {
    try {
      await scan();
    } catch (e) {
      log.warn(`terminal scan : ${(e as Error).message}`);
    }
    setTimeout(loop, 2000).unref();
  };
  void loop();
  log.info(tr`terminal : suivi des sessions claude hors tmux (~/.claude/sessions)`);
}

export function terminalSessionById(id: string): TerminalSession | undefined {
  for (const s of byPid.values()) if (s.session.id === id) return s;
  return undefined;
}

/** Session Terminal hors tmux vivante pour cette conversation Claude, s'il y en a une. */
export function liveTerminalByClaude(claudeSessionId: string): TerminalSession | undefined {
  for (const s of byPid.values()) if (s.claudeSessionId === claudeSessionId && s.session.status !== "done") return s;
  return undefined;
}
