import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { emit } from "../bus.js";
import { env, loadConfig, SERVER_ROOT } from "../config.js";
import { HOST, IS_MAC, IS_WIN } from "../platform.js";
import { slugify } from "../projects.js";
import { saveSessionsSoon } from "../store.js";
import { ATTACH_SCRIPT } from "../ptymux/client.js";
import { openTerminalWindow, openWindowsConsole } from "../terminalApp.js";
import { ApiError, type PermissionMode, type EffortLevel, type Session } from "../types.js";
import { HOOK_SOCKET, liveTmuxSession, monitorRunning, trackLaunched } from "./monitor.js";
import { newTmuxSession, TMUX_BIN, tmuxAvailable, USE_PTY } from "./tmux.js";
import { HUB_TMUX_PREFIX } from "./tmuxSession.js";
import { parseImagesMarker } from "../uploads.js";
import { tr } from "../i18n.js";

const run = promisify(execFile);
const HOOK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../hooks/agent-hub-hook.sh");
const NODE_HOOK_SCRIPT = path.join(path.dirname(HOOK_SCRIPT), "agent-hub-hook.mjs");
const HOOK_EVENTS: Record<string, { matcher?: string; timeout?: number }> = {
  SessionStart: {},
  UserPromptSubmit: {},
  Notification: {},
  Stop: {},
  StopFailure: {},
  SessionEnd: {},
  PostToolUse: { matcher: "*" },
  PostToolUseFailure: { matcher: "*" },
  PermissionRequest: { matcher: "*", timeout: 630 },
};

/** Les hooks agent-hub sont-ils déjà installés globalement (scripts/install-hooks.sh) ? Alors ne pas les doubler. */
function globalHooksInstalled(): boolean {
  try {
    return fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8").includes("agent-hub-hook.sh");
  } catch {
    return false;
  }
}

function hubHooks(): Record<string, unknown[]> {
  const hooks: Record<string, unknown[]> = {};
  for (const [ev, o] of Object.entries(HOOK_EVENTS)) {
    // Terminal intégré : node lancé sans shell (Windows n'a pas toujours bash). tmux : petit script sh, plus rapide.
    const run = USE_PTY ? { command: process.execPath, args: [NODE_HOOK_SCRIPT, ev, HOOK_SOCKET] } : { command: `${shellQuote(HOOK_SCRIPT)} ${ev} ${shellQuote(HOOK_SOCKET)}` };
    hooks[ev] = [{ ...(o.matcher ? { matcher: o.matcher } : {}), hooks: [{ type: "command", ...run, timeout: o.timeout ?? 5 }] }];
  }
  return hooks;
}

/** data/hooks-settings.json : réglages --settings utilisés par le wrapper zsh `claude` (shell/claude-tmux.zsh). */
export function writeHooksSettingsFile() {
  try {
    fs.writeFileSync(path.join(env.dataDir, "hooks-settings.json"), JSON.stringify({ hooks: hubHooks() }, null, 2) + "\n");
  } catch {
    /* data/ absent : le wrapper lance claude sans hooks */
  }
}

/** Réglages ajoutés à cette session seulement (--settings) : hooks du hub + règles alwaysAsk. */
function sessionSettings(): string | undefined {
  const settings: Record<string, unknown> = {};
  if (USE_PTY || (!globalHooksInstalled() && fs.existsSync(HOOK_SCRIPT))) settings.hooks = hubHooks();
  const ask = loadConfig().alwaysAsk;
  if (ask.length) settings.permissions = { ask };
  return Object.keys(settings).length ? JSON.stringify(settings) : undefined;
}

let claudeBin: string | undefined;
async function findClaude(): Promise<string> {
  if (claudeBin) return claudeBin;
  if (env.claudePath && fs.existsSync(env.claudePath)) return (claudeBin = env.claudePath);
  // À défaut : le Claude Code livré avec le SDK (même programme, figé à la version du paquet).
  const bundled = path.join(SERVER_ROOT, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, IS_WIN ? "claude.exe" : "claude");
  if (fs.existsSync(bundled)) return (claudeBin = bundled);
  if (!IS_WIN) try {
    const { stdout } = await run("/bin/sh", ["-lc", "command -v claude"]);
    if (stdout.trim()) return (claudeBin = stdout.trim());
  } catch {
    /* introuvable */
  }
  throw new ApiError(500, "internal", tr`Commande claude introuvable sur le ${HOST}`);
}

let tmuxPath: string | undefined;
async function findTmux(): Promise<string> {
  if (tmuxPath) return tmuxPath;
  if (TMUX_BIN.startsWith("/")) return (tmuxPath = TMUX_BIN);
  for (const c of ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux"]) if (fs.existsSync(c)) return (tmuxPath = c);
  return (tmuxPath = TMUX_BIN);
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Ouvre une fenêtre Terminal (macOS), attachée à la session tmux `name`. */
export async function openTmuxWindow(name: string, title = name): Promise<void> {
  if (IS_WIN) return openWindowsConsole(title, [ATTACH_SCRIPT, name]);
  if (USE_PTY) return openTerminalWindow(`exec ${shellQuote(process.execPath)} ${shellQuote(ATTACH_SCRIPT)} ${shellQuote(name)}`);
  const tmux = await findTmux();
  await openTerminalWindow(`exec ${shellQuote(tmux)} attach-session -t ${shellQuote(`=${name}`)}`);
}

export type LaunchOptions = {
  cwd: string;
  projectId: string;
  prompt?: string;
  title?: string;
  permissionMode: PermissionMode;
  model?: string;
  effort?: EffortLevel;
  /** Reprendre cette conversation Claude (claude --resume) au lieu d'en créer une. */
  resumeClaudeId?: string;
  openWindow: boolean;
};

/** POST /api/sessions runIn "terminal" : vrai claude interactif dans une session tmux "hub-…". */
export async function launchInTerminal(o: LaunchOptions): Promise<Session> {
  if (!loadConfig().tmuxEnabled || !monitorRunning() || !(await tmuxAvailable())) {
    throw new ApiError(
      501,
      "not_supported",
      tr`Les terminaux pilotables sont désactivés sur le ${HOST} (tmuxEnabled dans config.json)`,
    );
  }
  if (o.resumeClaudeId && liveTmuxSession(o.resumeClaudeId)) {
    throw new ApiError(409, "conflict", tr`Cette conversation est déjà ouverte dans un terminal`);
  }
  const claudeId = o.resumeClaudeId ?? randomUUID();
  const name = `${HUB_TMUX_PREFIX}${slugify(path.basename(o.cwd)).slice(0, 24) || "session"}-${randomUUID().slice(0, 4)}`;

  const args = o.resumeClaudeId ? ["--resume", claudeId] : ["--session-id", claudeId];
  args.push("--permission-mode", o.permissionMode); // explicite : sinon le defaultMode des réglages de l'utilisateur s'applique
  if (o.model) args.push("--model", o.model);
  if (o.effort) args.push("--effort", o.effort);
  if (o.title && !o.resumeClaudeId) args.push("--name", o.title);
  const settings = sessionSettings();
  if (settings) args.push("--settings", settings);
  if (o.prompt) args.push("--", o.prompt);

  // Le serveur peut lui-même tourner sous Claude Code : ne pas transmettre ces variables à claude, ni notre token.
  const hidden = (k: string) => /^(AGENT_HUB_|CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_EFFORT$)/.test(k);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !hidden(e[0])));
  const claude = await findClaude();
  // tmux : le serveur tmux a gardé l'environnement de son démarrage, d'où les « env -u »
  const argv = USE_PTY ? [claude, ...args] : ["/usr/bin/env", ...Object.keys(process.env).filter(hidden).flatMap((k) => ["-u", k]), claude, ...args];
  let pane: { paneId: string; target: string };
  try {
    pane = await newTmuxSession(name, o.cwd, argv, cleanEnv);
  } catch (e) {
    throw new ApiError(500, "internal", tr`Impossible d'ouvrir le terminal : ${(e as Error).message.slice(0, 300)}`);
  }

  const s = trackLaunched(claudeId, pane, o.cwd);
  const session = s.session;
  session.projectId = o.projectId;
  session.permissionMode = o.permissionMode;
  if (o.title) session.title = o.title.slice(0, 80);
  else if (o.prompt && /^\((tmux|terminal)\)/.test(session.title)) {
    session.title = parseImagesMarker(o.prompt).text.replace(/\s+/g, " ").slice(0, 60) || tr`Image jointe`;
  }
  if (o.model) session.model = o.model;
  if (o.effort) session.effort = o.effort;
  session.updatedAt = new Date().toISOString();
  saveSessionsSoon();
  emit("session.updated", { session });
  s.setStatus(o.prompt ? "running" : "waiting_input");

  if (o.openWindow && (IS_MAC || IS_WIN)) {
    // La session tourne même si la fenêtre ne s'ouvre pas (autorisation macOS manquante…).
    await openTmuxWindow(name, session.title).catch(() => {});
  }
  return session;
}
