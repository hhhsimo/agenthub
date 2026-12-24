import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { emit } from "../bus.js";
import { env, loadConfig } from "../config.js";
import { findProjectFor, slugify } from "../projects.js";
import { registerDriver } from "../sessions/manager.js";
import { openTmuxWindow } from "../tmux/launch.js";
import { HOST, IS_MAC, IS_WIN } from "../platform.js";
import { tr } from "../i18n.js";
import { capturePane, listPanes, newTmuxSession, processTable, tmuxAvailable, USE_PTY, type Pane } from "../tmux/tmux.js";
import { HUB_TMUX_PREFIX, tmuxInfo } from "../tmux/tmuxSession.js";
import { ApiError, type EffortLevel, type PermissionMode, type Session } from "../types.js";
import type { ScreenSession } from "./screenSession.js";
import { enabledEngines } from "./enabled.js";
import { cliAdapters, type CliAdapter, type CliEngine } from "./adapters.js";

/**
 * Suivi des sessions Gemini (`agy`) et Codex dans tmux, lancées par le hub ou à la main. Boucle séparée de celle de
 * Claude : une erreur ici ne touche jamais les sessions Claude. Ce qui dépend de l'outil est dans adapters.ts.
 */

const PANES_FILE = path.join(env.dataDir, "gemini-panes.json");

type Known = { engine?: CliEngine; hubId: string; pid: number; conversationId?: string; title: string; model?: string; permissionMode: PermissionMode; cwd: string; createdAt: string };
/** paneId → session : relu au démarrage, pour retrouver les terminaux restés ouverts. */
let known: Record<string, Known> = {};
const live = new Map<string, { s: ScreenSession; a: CliAdapter }>(); // paneId → session en cours
type Log = { info: (m: string) => void; warn: (m: string) => void };
let log: Log = console;
let started = false;
let tick = 0;

function save() {
  try {
    fs.writeFileSync(PANES_FILE, JSON.stringify(known, null, 2));
  } catch {
    /* ignoré */
  }
}

function remember(paneId: string, pid: number, s: ScreenSession, a: CliAdapter) {
  const x = s.session;
  const k: Known = {
    engine: a.id,
    hubId: x.id,
    pid,
    conversationId: s.conversationId,
    title: x.title,
    model: x.model,
    permissionMode: x.permissionMode,
    cwd: x.projectPath,
    createdAt: x.createdAt,
  };
  if (JSON.stringify(known[paneId]) === JSON.stringify(k)) return;
  known[paneId] = k;
  save();
}

type Procs = Map<number, { ppid: number; comm: string }>;

/** Agent du pane. On ne descend pas sous un Claude Code ni sous un autre agent : un `agy -p` lancé par Claude n'est pas une session. */
function agentOf(pane: Pane, procs: Procs, children: Map<number, number[]>): { a: CliAdapter; pid: number } | undefined {
  if (pane.agent) {
    const a = cliAdapters.find((x) => x.id === pane.agent); // terminal intégré : il sait ce qu'il héberge
    return a && { a, pid: pane.panePid };
  }
  const stack = [pane.panePid];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const comm = procs.get(pid)?.comm ?? "";
    const a = cliAdapters.find((x) => x.process.test(comm));
    if (a) return { a, pid };
    if (/(^|\/)claude$/.test(comm)) continue;
    stack.push(...(children.get(pid) ?? []));
  }
  return undefined;
}

function create(a: CliAdapter, pane: { paneId: string; target: string }, cwd: string, from: Partial<Known> = {}): ScreenSession {
  const now = new Date().toISOString();
  const session: Session = {
    id: from.hubId ?? `${a.id}-${randomUUID()}`,
    source: "tmux",
    engine: a.id,
    projectId: findProjectFor(cwd)?.id ?? slugify(path.basename(cwd)),
    projectPath: cwd,
    title: from.title ?? `(tmux) ${path.basename(cwd)}`,
    status: "waiting_input",
    permissionMode: from.permissionMode ?? "auto",
    ...(from.model ? { model: from.model } : {}),
    createdAt: from.createdAt ?? now,
    updatedAt: now,
    pendingRequests: [],
    lastSeq: 0,
    stats: { turns: 0, costUsd: 0 },
    tmux: tmuxInfo(pane.target),
  };
  const s = a.create(session, pane.paneId);
  live.set(pane.paneId, { s, a });
  if (from.conversationId) s.setConversation(from.conversationId); // relit l'historique avant l'annonce au hub
  registerDriver(s, true);
  log.info(`${a.id} : session suivie ${session.id} (pane ${pane.target}, ${cwd})`);
  return s;
}

async function scan() {
  tick++;
  const panes = await listPanes();
  if (!panes.length && !live.size) return;
  const procs: Procs = panes.length ? await processTable() : new Map();
  const children = new Map<number, number[]>();
  for (const [pid, p] of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), pid]);
  const found = new Map<string, { pane: Pane; pid: number; a: CliAdapter }>();
  for (const pane of panes) {
    const hit = agentOf(pane, procs, children);
    if (hit) found.set(pane.paneId, { pane, ...hit });
  }

  for (const [paneId, { s, a }] of live) {
    if (s.session.status !== "done") {
      if (found.get(paneId)?.a === a || Date.now() - s.launchedAt < 15_000) continue;
      s.setDone("process_exit");
    }
    live.delete(paneId);
    delete known[paneId];
    save();
  }

  for (const [paneId, { pane, pid, a }] of found) {
    let s = live.get(paneId)?.s;
    if (!s) {
      const k = known[paneId];
      if (k && k.pid === pid && (k.engine ?? "gemini") === a.id) s = create(a, pane, k.cwd, k);
      else {
        // `agy -p`, `codex login`… : pas de zone de saisie → pas une session.
        if (!a.readable(await capturePane(paneId, 0))) continue;
        s = create(a, pane, pane.currentPath);
      }
    }
    s.updateTarget(pane.target);
    if (!s.conversationId || tick % 5 === 0) {
      const taken = new Set([...live.entries()].filter(([p]) => p !== paneId).map(([, x]) => x.s.conversationId).filter((x): x is string => !!x));
      const conv = await a.findConversation({ pid, startedAt: pane.startedAt, cwd: s.session.projectPath, current: s.conversationId, taken });
      if (conv && s.conversationId && conv !== s.conversationId) {
        // /clear, /resume : nouvelle conversation dans le même terminal, l'ancienne est terminée (comme pour Claude).
        s.setDone("closed");
        s = create(a, pane, s.session.projectPath, { conversationId: conv, permissionMode: s.session.permissionMode });
      } else if (conv && !s.conversationId) s.setConversation(conv);
    }
    await s.reconcile();
    remember(paneId, pid, s, a);
  }
}

export async function startCliMonitor(logger: Log) {
  log = logger;
  if (!loadConfig().tmuxEnabled || !(await tmuxAvailable())) return;
  try {
    known = JSON.parse(fs.readFileSync(PANES_FILE, "utf8"));
  } catch {
    known = {};
  }
  started = true;
  for (const a of cliAdapters) if (enabledEngines().includes(a.id)) a.start(); // version et modèles lus en arrière-plan
  const loop = async () => {
    try {
      await scan();
    } catch (e) {
      log.warn(tr`agents en terminal : ${(e as Error).message}`);
    }
    setTimeout(loop, live.size ? 1500 : 3000).unref();
  };
  void loop();
}

function conversationOpen(engine: CliEngine, conversationId: string): boolean {
  return [...live.values()].some(({ s, a }) => a.id === engine && s.conversationId === conversationId && s.session.status !== "done");
}

export type CliLaunch = {
  cwd: string;
  projectId: string;
  prompt?: string;
  title?: string;
  permissionMode: PermissionMode;
  model?: string;
  /** Modèle demandé par l'utilisateur (et non repris de l'ancienne session). */
  modelChosen?: boolean;
  effort?: EffortLevel;
  resumeConversationId?: string;
  openWindow: boolean;
};

/** POST /api/sessions { engine: "gemini" | "codex" } : vrai outil interactif dans une session tmux « hub-… », fenêtre Terminal ouverte. */
export async function launchCli(engine: CliEngine, o: CliLaunch): Promise<Session> {
  if (!started) throw new ApiError(501, "not_supported", tr`Les terminaux pilotables sont désactivés sur le ${HOST} (tmuxEnabled dans config.json)`);
  const a = cliAdapters.find((x) => x.id === engine)!;
  if (!enabledEngines().includes(engine)) throw new ApiError(400, "bad_request", tr`${a.label} n'est pas activé (engines dans config.json, ou npm run agents)`);
  const eng = a.engine();
  const bin = a.bin();
  if (!bin || !eng.available) throw new ApiError(503, "internal", eng.reason ?? tr`${a.label} indisponible`);
  if (!eng.permissionModes.includes(o.permissionMode)) {
    throw new ApiError(400, "bad_request", tr`permissionMode non disponible pour ${a.label} (attendu : ${eng.permissionModes.join(", ")})`);
  }
  // Reprise : l'ancien modèle peut avoir disparu de la liste → celui par défaut de l'outil.
  if (o.resumeConversationId && !o.modelChosen && eng.models && !eng.models.some((m) => m.id === o.model)) o = { ...o, model: undefined, effort: undefined };
  const model = eng.models?.find((m) => m.id === o.model);
  if (o.model && eng.models && !model) throw new ApiError(400, "bad_request", tr`Modèle ${a.label} inconnu : ${o.model}`);
  if (o.effort && model && !model.effortLevels?.includes(o.effort)) throw new ApiError(400, "bad_request", tr`effort non accepté par ${model.name}`);
  if (o.resumeConversationId && conversationOpen(engine, o.resumeConversationId)) {
    throw new ApiError(409, "conflict", tr`Cette conversation est déjà ouverte dans un terminal`);
  }
  const name = `${HUB_TMUX_PREFIX}${slugify(path.basename(o.cwd)).slice(0, 24) || "session"}-${randomUUID().slice(0, 4)}`;
  // Ni notre token, ni les variables d'une session Claude Code parente, ni la clé d'API d'Anthropic.
  const hidden = (k: string) => /^(AGENT_HUB_|CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_EFFORT$|ANTHROPIC_)/.test(k);
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !hidden(e[0])));
  const argv = USE_PTY ? [bin, ...a.args(o)] : ["/usr/bin/env", ...Object.keys(process.env).filter(hidden).flatMap((k) => ["-u", k]), bin, ...a.args(o)];
  let pane: { paneId: string; target: string };
  try {
    pane = await newTmuxSession(name, o.cwd, argv, env, a.id);
  } catch (e) {
    throw new ApiError(500, "internal", tr`Impossible d'ouvrir le terminal : ${(e as Error).message.slice(0, 300)}`);
  }

  const s = create(a, pane, o.cwd, {
    title: o.title ?? (o.prompt ? o.prompt.replace(/\s+/g, " ").slice(0, 60) : undefined),
    permissionMode: o.permissionMode,
    model: o.model,
    conversationId: o.resumeConversationId,
  });
  s.launchedAt = Date.now();
  s.session.projectId = o.projectId;
  if (o.effort) s.session.effort = o.effort;
  s.setStatus(o.prompt ? "running" : "waiting_input");
  emit("session.updated", { session: s.session });
  if (o.openWindow && (IS_MAC || IS_WIN)) await openTmuxWindow(name, s.session.title).catch(() => {});
  return s.session;
}
