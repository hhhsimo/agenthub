import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { findBin } from "../platform.js";

const run = promisify(execFile);
const TMUX = process.env.TMUX_BIN ?? findBin("tmux") ?? "tmux";
/** Config tmux partagée avec le wrapper zsh (shell/agent-hub.tmux.conf), chargée au démarrage du serveur tmux. */
const TMUX_CONF = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../shell/agent-hub.tmux.conf");

export type Pane = {
  paneId: string; // "%3" — stable tant que le pane existe
  target: string; // "main:2.0"
  panePid: number;
  currentCommand: string;
  currentPath: string;
  /** Terminal intégré : agent hébergé et heure de lancement (tmux : lus dans la liste des process). */
  agent?: string;
  startedAt?: number;
};

export async function tmuxAvailable(): Promise<boolean> {
  try {
    await run(TMUX, ["-V"]);
    return true;
  } catch {
    return false;
  }
}

/** Tous les panes de tous les serveurs tmux (socket par défaut). [] si aucun serveur. */
export async function listPanes(): Promise<Pane[]> {
  try {
    const { stdout } = await run(TMUX, [
      "list-panes",
      "-a",
      "-F",
      "#{pane_id}\t#{session_name}:#{window_index}.#{pane_index}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}",
    ]);
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [paneId, target, pid, cmd, cwd] = l.split("\t");
        return { paneId, target, panePid: Number(pid), currentCommand: cmd, currentPath: cwd };
      });
  } catch {
    return []; // "no server running"
  }
}

/** pid → { ppid, args } pour tous les process. */
export async function processTable(): Promise<Map<number, { ppid: number; comm: string }>> {
  const map = new Map<number, { ppid: number; comm: string }>();
  const { stdout } = await run("ps", ["-Ao", "pid=,ppid=,comm="], { maxBuffer: 16 * 1024 * 1024 });
  for (const line of stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) map.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
  }
  return map;
}

/** Le pane fait-il tourner Claude Code (process "claude" parmi ses descendants) ? */
export function paneRunsClaude(pane: Pane, procs: Map<number, { ppid: number; comm: string }>): boolean {
  if (/(^|\/)claude$/.test(pane.currentCommand)) return true;
  const children = new Map<number, number[]>();
  for (const [pid, p] of procs) {
    const list = children.get(p.ppid) ?? [];
    list.push(pid);
    children.set(p.ppid, list);
  }
  const stack = [pane.panePid];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const comm = procs.get(pid)?.comm ?? "";
    if (/(^|\/)claude$/.test(comm)) return true;
    stack.push(...(children.get(pid) ?? []));
  }
  return false;
}

export async function capturePane(paneId: string, lines = 25): Promise<string> {
  try {
    const { stdout } = await run(TMUX, ["capture-pane", "-p", "-t", paneId, "-S", `-${lines}`]);
    return stdout;
  } catch {
    return "";
  }
}

/**
 * Vide la zone de saisie de Claude Code (ex. prompt restauré après un Échap) :
 * pour chaque ligne de la zone : fin de ligne, Ctrl-U, puis retour arrière pour remonter.
 */
export async function clearInput(paneId: string): Promise<void> {
  const n = inputLines(await capturePane(paneId, 80));
  for (let i = 0; i < n; i++) {
    await run(TMUX, ["send-keys", "-t", paneId, "C-e", "C-u", ...(i < n - 1 ? ["BSpace"] : [])]);
  }
}

/** Nombre de lignes de la zone de saisie de Claude Code (au moins 1). */
export function inputLines(screen: string): number {
  const lines = screen.split("\n");
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("❯")) {
      idx = i;
      break;
    }
  }
  let n = 1;
  if (idx >= 0) for (let j = idx + 1; j < lines.length && !/^─{5,}/.test(lines[j].trim()); j++) n++;
  return Math.min(n, 50);
}

/** Colle du texte (bracketed paste : multi-lignes sûr) puis valide avec Entrée. */
export async function pasteAndSubmit(paneId: string, text: string): Promise<void> {
  await clearInput(paneId);
  await paste(paneId, text);
  await new Promise((r) => setTimeout(r, 150));
  await run(TMUX, ["send-keys", "-t", paneId, "Enter"]);
}

/** Collage seul : le texte de plusieurs lignes reste un seul message. */
export async function paste(paneId: string, text: string): Promise<void> {
  const buf = `agent-hub-${process.pid}-${Date.now()}`;
  await new Promise<void>((resolve, reject) => {
    const p = spawn(TMUX, ["load-buffer", "-b", buf, "-"]);
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tmux load-buffer: code ${code}`))));
    p.stdin.end(text);
  });
  await run(TMUX, ["paste-buffer", "-p", "-d", "-b", buf, "-t", paneId]);
}

export async function sendKeys(paneId: string, ...keys: string[]): Promise<void> {
  await run(TMUX, ["send-keys", "-t", paneId, ...keys]);
}

export async function killTmuxSession(name: string): Promise<void> {
  try {
    await run(TMUX, ["kill-session", "-t", `=${name}`]);
  } catch {
    /* déjà fermée */
  }
}

/** Crée une session tmux détachée qui lance `argv` dans `cwd`. Renvoie le pane créé. */
export async function newTmuxSession(name: string, cwd: string, argv: string[], cleanEnv: Record<string, string>): Promise<{ paneId: string; target: string }> {
  // Si ce new-session démarre le serveur tmux, il hérite de cet environnement.
  const { stdout } = await run(TMUX, [
    "-f", TMUX_CONF,
    "new-session", "-d", "-P", "-F", "#{pane_id}\t#{session_name}:#{window_index}.#{pane_index}",
    "-s", name, "-c", cwd, "-x", "220", "-y", "50", "--", ...argv,
  ], { env: cleanEnv });
  const [paneId, target] = stdout.trim().split("\t");
  return { paneId, target };
}

/** ttys des clients attachés à une session tmux (ex. "/dev/ttys008"). */
export async function tmuxClientTtys(name: string): Promise<string[]> {
  try {
    const { stdout } = await run(TMUX, ["list-clients", "-t", `=${name}`, "-F", "#{client_tty}"]);
    return stdout.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** ttys de tous les panes tmux (pour reconnaître un claude qui tourne dans tmux). */
export async function paneTtys(): Promise<Set<string>> {
  try {
    const { stdout } = await run(TMUX, ["list-panes", "-a", "-F", "#{pane_tty}"]);
    return new Set(stdout.split("\n").filter(Boolean));
  } catch {
    return new Set();
  }
}

export const TMUX_BIN = TMUX;

/** Taille du pane et position du curseur. */
export async function paneInfo(paneId: string): Promise<{ cols: number; rows: number; cursorX: number; cursorY: number } | undefined> {
  try {
    const { stdout } = await run(TMUX, ["display-message", "-p", "-t", paneId, "#{pane_width} #{pane_height} #{cursor_x} #{cursor_y}"]);
    const [cols, rows, cursorX, cursorY] = stdout.trim().split(" ").map(Number);
    return { cols, rows, cursorX, cursorY };
  } catch {
    return undefined;
  }
}

/** Écran visible du pane (texte brut, lignes repliées rejointes), précédé de `history` lignes d'historique. */
export async function capturePaneScreen(paneId: string, history = 0): Promise<string> {
  const args = ["capture-pane", "-p", "-J", "-t", paneId];
  if (history > 0) args.push("-S", `-${history}`);
  const { stdout } = await run(TMUX, args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n+$/, "");
}

/** Touches nommées autorisées pour POST /keys (§7 ter.2 bis). */
export const NAMED_KEYS = new Set(["Up", "Down", "Left", "Right", "Enter", "Escape", "Tab", "BTab", "Space", "BSpace", "PageUp", "PageDown", "Home", "End", "C-c"]);

/** Envoie une suite de touches validées : nommées telles quelles, caractère seul en littéral (-l). */
export async function sendKeyList(paneId: string, keys: string[]): Promise<void> {
  for (const k of keys) {
    if (NAMED_KEYS.has(k)) await run(TMUX, ["send-keys", "-t", paneId, k]);
    else await run(TMUX, ["send-keys", "-t", paneId, "-l", "--", k]);
  }
}

/** Le pane fait-il encore tourner claude ? (false si le pane a disparu) */
export async function paneStillRunsClaude(paneId: string): Promise<boolean> {
  const pane = (await listPanes()).find((p) => p.paneId === paneId);
  if (!pane) return false;
  return paneRunsClaude(pane, await processTable());
}

/** Clients tmux attachés : nom de session → ttys. */
export async function listClients(): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  try {
    const { stdout } = await run(TMUX, ["list-clients", "-F", "#{session_name}\t#{client_tty}"]);
    for (const line of stdout.split("\n").filter(Boolean)) {
      const [name, tty] = line.split("\t");
      map.set(name, [...(map.get(name) ?? []), tty]);
    }
  } catch {
    /* pas de serveur tmux */
  }
  return map;
}
