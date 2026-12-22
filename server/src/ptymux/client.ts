import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { nameOfPane, pidAlive, readState, STATE_DIR, stateFile, type HostSpec, type Request, type ScreenInfo, type TerminalState } from "./protocol.js";
import { tr } from "../i18n.js";

/** Côté serveur : les mêmes opérations que tmux.ts, sur les terminaux de ptymux. */

const here = path.dirname(fileURLToPath(import.meta.url));
export const ATTACH_SCRIPT = path.join(here, "attach.js");

/** Terminaux vivants ; les fichiers d'état d'un process disparu (PC éteint…) sont retirés. */
export function listTerminals(): TerminalState[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(STATE_DIR).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: TerminalState[] = [];
  for (const f of files) {
    const st = readState(f.slice(0, -5));
    if (!st) continue;
    if (pidAlive(st.hostPid) && pidAlive(st.childPid)) out.push(st);
    else if (!pidAlive(st.hostPid)) fs.rmSync(stateFile(st.name), { force: true });
  }
  return out;
}

/** Une demande, une réponse. */
export function request<T>(name: string, m: Request, timeoutMs = 5000): Promise<T> {
  const st = readState(name);
  if (!st) return Promise.reject(new Error(tr`terminal fermé`));
  return new Promise<T>((resolve, reject) => {
    const s = net.connect(st.socket);
    const timer = setTimeout(() => s.destroy(new Error(tr`terminal : délai dépassé`)), timeoutMs);
    s.on("error", reject);
    s.on("close", () => (clearTimeout(timer), reject(new Error(tr`terminal fermé`))));
    s.on("connect", () => s.write(JSON.stringify({ ...m, id: 1, secret: st.secret }) + "\n"));
    readline.createInterface({ input: s }).on("line", (line) => {
      const r = JSON.parse(line) as { id?: number; data?: T; error?: string };
      if (r.id !== 1) return;
      if (r.error) reject(new Error(r.error));
      else resolve(r.data as T);
      s.end();
    });
  });
}

export const info = (paneId: string) => request<ScreenInfo>(nameOfPane(paneId), { cmd: "info" });
export const screen = (paneId: string, history: number, join: boolean) => request<string>(nameOfPane(paneId), { cmd: "screen", history, join });
export const input = (paneId: string, data: string) => request<true>(nameOfPane(paneId), { cmd: "input", data });
export const paste = (paneId: string, data: string) => request<true>(nameOfPane(paneId), { cmd: "paste", data });
export const kill = (name: string) => request<true>(name, { cmd: "kill" });

/** Démarre un terminal détaché et attend qu'il soit joignable. */
export async function startTerminal(spec: HostSpec): Promise<TerminalState> {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(STATE_DIR, `${randomUUID()}.spec`);
  fs.writeFileSync(file, JSON.stringify(spec), { mode: 0o600 });
  const log = path.join(STATE_DIR, "last-error.log");
  const err = fs.openSync(log, "w", 0o600);
  const p = spawn(process.execPath, [path.join(here, "host.js"), file], { detached: true, stdio: ["ignore", "ignore", err], windowsHide: true, cwd: spec.cwd });
  fs.closeSync(err);
  let failed: string | undefined;
  p.on("error", (e) => (failed = e.message));
  p.on("exit", (code) => (failed ??= tr`arrêté (code ${code})`));
  p.unref();
  for (let i = 0; i < 150; i++) {
    const st = readState(spec.name);
    if (st) return st;
    if (failed) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  fs.rmSync(file, { force: true });
  const detail = fs.readFileSync(log, "utf8").trim().split("\n").filter((l) => /error/i.test(l)).slice(-1)[0] ?? "";
  throw new Error(tr`le terminal n'a pas démarré : ${failed ?? tr`délai dépassé`} ${detail}`.trim());
}
