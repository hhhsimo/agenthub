import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import type { Terminal as XTerm } from "@xterm/headless";
import type { SerializeAddon as Serialize } from "@xterm/addon-serialize";
import { IS_WIN } from "../platform.js";
import { paneIdOf, socketPath, STATE_DIR, stateFile, type HostSpec, type Request, type ScreenInfo, type TerminalState } from "./protocol.js";

/**
 * Un terminal : Claude Code dans un pseudo-terminal (ConPTY sous Windows), l'écran tenu à jour en mémoire, et un
 * canal local pour le lire, y taper, ou y attacher une fenêtre. Lancé par client.ts : node host.js <fichier spec>.
 * S'arrête avec le programme qu'il héberge.
 */

const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/headless") as { Terminal: typeof XTerm };
const { SerializeAddon } = require("@xterm/addon-serialize") as { SerializeAddon: typeof Serialize };
const pty = require("node-pty") as typeof import("node-pty");

const specFile = process.argv[2];
const spec = JSON.parse(fs.readFileSync(specFile, "utf8")) as HostSpec;
fs.rmSync(specFile, { force: true });

if (!IS_WIN) {
  // Le paquet npm de node-pty perd le droit d'exécution de ce petit programme (macOS).
  try {
    const dir = path.join(path.dirname(require.resolve("node-pty/package.json")), "prebuilds", `${process.platform}-${process.arch}`);
    fs.chmodSync(path.join(dir, "spawn-helper"), 0o755);
  } catch {
    /* compilé sur place : déjà exécutable */
  }
}

const term = new Terminal({ allowProposedApi: true, cols: spec.cols, rows: spec.rows, scrollback: 10_000 });
const serializer = new SerializeAddon();
term.loadAddon(serializer);
let title = "";
term.onTitleChange((t) => (title = t));

const child = pty.spawn(spec.argv[0], spec.argv.slice(1), {
  name: "xterm-256color",
  cols: spec.cols,
  rows: spec.rows,
  cwd: spec.cwd,
  env: spec.env,
  // ConPTY livré avec node-pty : plus récent que celui de Windows 10 (collage multi-lignes, couleurs)
  ...(IS_WIN ? { useConpty: true, useConptyDll: true } : {}),
});

/** Fenêtres attachées : elles reçoivent la sortie brute. */
const clients = new Map<net.Socket, number>(); // → pid de la fenêtre
const send = (s: net.Socket, m: object) => s.writable && s.write(JSON.stringify(m) + "\n");

child.onData((d) => {
  term.write(d);
  for (const c of clients.keys()) send(c, { out: d });
});
// Questions du programme au terminal (type, couleurs…) : on répond, sauf si une vraie fenêtre le fait déjà.
term.onData((d) => {
  if (!clients.size) child.write(d);
});

function resize(cols: number, rows: number) {
  const c = Math.min(500, Math.max(20, Math.round(cols) || 0));
  const r = Math.min(300, Math.max(5, Math.round(rows) || 0));
  if (c === term.cols && r === term.rows) return;
  term.resize(c, r);
  child.resize(c, r);
}

/** Écran visible, précédé de `history` lignes ; `join` recolle les lignes repliées. */
function screen(history: number, join: boolean): string {
  const b = term.buffer.active;
  const out: string[] = [];
  for (let y = Math.max(0, b.baseY - history); y < b.baseY + term.rows; y++) {
    const line = b.getLine(y);
    if (!line) continue;
    const wrapped = b.getLine(y + 1)?.isWrapped ?? false;
    const text = line.translateToString(!(join && wrapped));
    if (join && line.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  return out.map((l) => l.replace(/\s+$/, "")).join("\n");
}

const secret = randomBytes(24).toString("base64url");
const okSecret = (s: unknown) => {
  const a = Buffer.from(String(s ?? ""));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** xterm traite la sortie par morceaux : attendre qu'il ait fini avant de lire l'écran. */
const settled = () => new Promise<void>((r) => term.write("", r));

async function handle(s: net.Socket, m: Request): Promise<unknown> {
  switch (m.cmd) {
    case "info": {
      await settled();
      const b = term.buffer.active;
      return { cols: term.cols, rows: term.rows, cursorX: b.cursorX, cursorY: b.cursorY, title, clients: [...clients.values()] } satisfies ScreenInfo;
    }
    case "screen":
      await settled();
      return screen(Math.min(10_000, Math.max(0, m.history | 0)), m.join);
    case "input":
      child.write(m.data);
      return true;
    case "paste": {
      // collage « entre crochets » : un texte de plusieurs lignes n'est pas validé à la première
      const text = m.data.replace(/\r\n?|\n/g, "\r").replace(/\x1b/g, "");
      child.write(term.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text);
      return true;
    }
    case "resize":
      resize(m.cols, m.rows);
      return true;
    case "attach": {
      await settled();
      send(s, { out: serializer.serialize({ scrollback: 2000 }) });
      clients.set(s, Number(m.pid) || 0);
      resize(m.cols, m.rows);
      return true;
    }
    case "kill":
      setTimeout(() => finish(0), 3000).unref();
      child.kill();
      return true;
  }
}

const socket = socketPath(spec.name);
if (!IS_WIN) fs.rmSync(socket, { force: true });
const server = net.createServer((s) => {
  let trusted = false;
  s.on("error", () => {});
  s.on("close", () => clients.delete(s));
  readline.createInterface({ input: s }).on("line", async (line) => {
    let m: Request & { id?: number; secret?: string };
    try {
      m = JSON.parse(line);
    } catch {
      return void s.destroy();
    }
    if (!trusted && !(trusted = okSecret(m.secret))) return void s.destroy();
    try {
      send(s, { id: m.id, data: await handle(s, m) });
    } catch (e) {
      send(s, { id: m.id, error: (e as Error).message });
    }
  });
});

let finished = false;
function finish(code: number) {
  if (finished) return;
  finished = true;
  fs.rmSync(stateFile(spec.name), { force: true });
  if (!IS_WIN) fs.rmSync(socket, { force: true });
  for (const c of clients.keys()) c.end(JSON.stringify({ exit: code }) + "\n");
  setTimeout(() => process.exit(0), 200);
}
child.onExit(({ exitCode }) => finish(exitCode));
process.on("SIGHUP", () => {}); // la fenêtre qui l'a lancé se ferme : on continue

server.listen(socket, () => {
  if (!IS_WIN) fs.chmodSync(socket, 0o600);
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const state: TerminalState = {
    name: spec.name,
    paneId: paneIdOf(spec.name),
    socket,
    secret,
    hostPid: process.pid,
    childPid: child.pid,
    cwd: spec.cwd,
    createdAt: new Date().toISOString(),
    ...(spec.agent ? { agent: spec.agent } : {}),
  };
  // écrit d'un coup : le serveur lit ce dossier en permanence
  const tmp = `${stateFile(spec.name)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, stateFile(spec.name));
});
