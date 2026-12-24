import { HUB_HOME, IS_WIN, findBin } from "../platform.js";
import * as pty from "../ptymux/client.js";
import * as cli from "./tmuxCli.js";
import { paneIdOf } from "../ptymux/protocol.js";
import type { Pane } from "./tmuxCli.js";
import { tr } from "../i18n.js";

/**
 * Terminaux pilotables, quel que soit le système : tmux s'il est installé (macOS), sinon ptymux (Windows, ou Mac
 * sans tmux). Le reste du serveur ne connaît que ces fonctions. AGENT_HUB_MUX=pty force ptymux.
 */

export type { Pane } from "./tmuxCli.js";
export { NAMED_KEYS } from "./tmuxCli.js";

export const USE_PTY = IS_WIN || process.env.AGENT_HUB_MUX === "pty" || !(process.env.TMUX_BIN || findBin("tmux"));
export const MUX_NAME = USE_PTY ? tr`terminal intégré` : "tmux";

export const tmuxAvailable = async () => USE_PTY || cli.tmuxAvailable();

export async function listPanes(): Promise<Pane[]> {
  if (!USE_PTY) return cli.listPanes();
  return pty.listTerminals().map((t) => ({ paneId: t.paneId, target: `${t.name}:0.0`, panePid: t.childPid, currentCommand: t.agent ?? "claude", currentPath: t.cwd, agent: t.agent ?? "claude", startedAt: Date.parse(t.createdAt) }));
}

/** ptymux sait quel agent il héberge : inutile de chercher parmi les process. */
export const processTable = async () => (USE_PTY && IS_WIN ? new Map<number, { ppid: number; comm: string }>() : cli.processTable());
export const paneRunsClaude: typeof cli.paneRunsClaude = (pane, procs) => cli.paneRunsClaude(pane, procs);

export async function paneStillRunsClaude(paneId: string): Promise<boolean> {
  return USE_PTY ? pty.listTerminals().some((t) => t.paneId === paneId) : cli.paneStillRunsClaude(paneId);
}

export async function capturePane(paneId: string, lines = 25): Promise<string> {
  return USE_PTY ? pty.screen(paneId, lines, false).catch(() => "") : cli.capturePane(paneId, lines);
}

export async function capturePaneScreen(paneId: string, history = 0): Promise<string> {
  if (!USE_PTY) return cli.capturePaneScreen(paneId, history);
  return (await pty.screen(paneId, history, true)).replace(/\n+$/, "");
}

export async function paneInfo(paneId: string) {
  if (!USE_PTY) return cli.paneInfo(paneId);
  return pty.info(paneId).catch(() => undefined);
}

/* ---------- écrire ---------- */

const SEQ: Record<string, string> = {
  Up: "\x1b[A", Down: "\x1b[B", Right: "\x1b[C", Left: "\x1b[D", Home: "\x1b[H", End: "\x1b[F",
  PageUp: "\x1b[5~", PageDown: "\x1b[6~", Enter: "\r", Escape: "\x1b", Tab: "\t", BTab: "\x1b[Z", Space: " ",
  BSpace: "\x7f", "C-c": "\x03", "C-e": "\x05", "C-u": "\x15", "C-k": "\x0b", "M-j": "\x1bj",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function sendKeys(paneId: string, ...keys: string[]): Promise<void> {
  if (!USE_PTY) return cli.sendKeys(paneId, ...keys);
  if (keys[0] === "-l") return void (await pty.input(paneId, keys.slice(1).join("")));
  return sendKeyList(paneId, keys);
}

/** Touches une par une : Échap suivi d'autre chose dans le même paquet serait lu comme Alt+touche. */
export async function sendKeyList(paneId: string, keys: string[]): Promise<void> {
  if (!USE_PTY) return cli.sendKeyList(paneId, keys);
  for (const [i, k] of keys.entries()) {
    if (i) await sleep(keys[i - 1] === "Escape" ? 80 : 15);
    await pty.input(paneId, SEQ[k] ?? k);
  }
}

export async function clearInput(paneId: string): Promise<void> {
  if (!USE_PTY) return cli.clearInput(paneId);
  const n = cli.inputLines(await capturePane(paneId, 80));
  for (let i = 0; i < n; i++) await sendKeyList(paneId, ["C-e", "C-u", ...(i < n - 1 ? ["BSpace"] : [])]);
}

export async function pasteAndSubmit(paneId: string, text: string): Promise<void> {
  if (!USE_PTY) return cli.pasteAndSubmit(paneId, text);
  await clearInput(paneId);
  await pty.paste(paneId, text);
  await sleep(200);
  await pty.input(paneId, "\r");
}

/** Colle sans valider. */
export async function paste(paneId: string, text: string): Promise<void> {
  if (!USE_PTY) return cli.paste(paneId, text);
  await pty.paste(paneId, text);
}

/* ---------- créer, fermer, fenêtres ---------- */

export async function newTmuxSession(name: string, cwd: string, argv: string[], env: Record<string, string>, agent?: string): Promise<{ paneId: string; target: string }> {
  if (!USE_PTY) return cli.newTmuxSession(name, cwd, argv, env);
  const t = await pty.startTerminal({
    name,
    cwd,
    argv,
    ...(agent ? { agent } : {}),
    cols: 120,
    rows: 40,
    // le hook (hooks/agent-hub-hook.mjs) dit au serveur quel terminal parle
    env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", AGENT_HUB_PANE: paneIdOf(name), AGENT_HUB_HOME: HUB_HOME },
  });
  return { paneId: t.paneId, target: `${name}:0.0` };
}

export async function killTmuxSession(name: string): Promise<void> {
  if (USE_PTY) await pty.kill(name).catch(() => {});
  else await cli.killTmuxSession(name);
}

/** Fenêtres qui affichent ce terminal en ce moment. */
export async function attachedWindows(name: string): Promise<{ pids: number[]; title: string }> {
  const i = USE_PTY ? await pty.info(paneIdOf(name)).catch(() => undefined) : undefined;
  return { pids: i?.clients ?? [], title: i?.title ?? "" };
}

export const tmuxClientTtys = async (name: string) => (USE_PTY ? [] : cli.tmuxClientTtys(name));
export const paneTtys = async () => (USE_PTY ? new Set<string>() : cli.paneTtys());
export const listClients = async () => (USE_PTY ? new Map<string, string[]>() : cli.listClients());
export const TMUX_BIN = cli.TMUX_BIN;
/** Process hébergés par ptymux : à ne pas suivre une 2e fois comme sessions ouvertes à la main. */
export const ptyPids = () => new Set(USE_PTY ? pty.listTerminals().map((t) => t.childPid) : []);
