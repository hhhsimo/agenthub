import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HUB_HOME, IS_WIN } from "../platform.js";

/**
 * « ptymux » : l'équivalent de tmux pour Windows (et pour un Mac sans tmux). Un process par terminal (host.ts),
 * détaché du serveur : Claude Code continue si le serveur redémarre ou si la fenêtre est fermée.
 * Le serveur et les fenêtres s'y connectent par un canal nommé (Windows) ou une socket Unix.
 *
 * Messages : une ligne JSON chacun. Le premier porte le secret du terminal, lu dans son fichier d'état.
 */

export const STATE_DIR = path.join(HUB_HOME, "terminals");

export type TerminalState = {
  name: string;
  paneId: string;
  socket: string;
  secret: string;
  hostPid: number;
  childPid: number;
  cwd: string;
  createdAt: string;
  /** Agent hébergé ; absent = Claude Code. */
  agent?: string;
};

/** Ce qu'il faut pour démarrer un terminal (fichier temporaire lu puis supprimé par host.ts : l'environnement peut contenir des clés). */
export type HostSpec = { name: string; cwd: string; argv: string[]; env: Record<string, string>; cols: number; rows: number; agent?: string };

export type Request =
  | { cmd: "info" }
  | { cmd: "screen"; history: number; join: boolean }
  | { cmd: "input"; data: string }
  | { cmd: "paste"; data: string }
  | { cmd: "resize"; cols: number; rows: number }
  | { cmd: "attach"; cols: number; rows: number; pid: number }
  | { cmd: "kill" };

export type ScreenInfo = { cols: number; rows: number; cursorX: number; cursorY: number; title: string; clients: number[] };

export const paneIdOf = (name: string) => `%p-${name}`;
export const nameOfPane = (paneId: string) => paneId.replace(/^%p-/, "");
export const stateFile = (name: string) => path.join(STATE_DIR, `${name}.json`);

export function socketPath(name: string): string {
  const id = createHash("sha256").update(`${os.userInfo().username}|${HUB_HOME}|${name}`).digest("hex").slice(0, 16);
  // socket Unix : chemin de 104 caractères au plus → dossier temporaire et nom court
  return IS_WIN ? `\\\\.\\pipe\\agenthub-${id}` : path.join(os.tmpdir(), `agenthub-${id}.sock`);
}

export function readState(name: string): TerminalState | undefined {
  try {
    return JSON.parse(fs.readFileSync(stateFile(name), "utf8")) as TerminalState;
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
