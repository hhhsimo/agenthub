import net from "node:net";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { readState } from "./protocol.js";

/**
 * Affiche un terminal ptymux dans la fenêtre courante : node attach.js <nom>.
 * Fermer la fenêtre détache seulement ; Claude Code continue et reste pilotable depuis le hub.
 */
export function attach(name: string): Promise<number> {
  const st = readState(name);
  if (!st) {
    console.error("Ce terminal est fermé.");
    return Promise.resolve(1);
  }
  return new Promise((resolve) => {
    const s = net.connect(st.socket);
    const { stdin, stdout } = process;
    const size = () => ({ cols: stdout.columns || 120, rows: stdout.rows || 30 });
    const send = (m: object) => s.writable && s.write(JSON.stringify(m) + "\n");
    let code = 0;
    const restore = () => {
      // rend le terminal dans un état normal : curseur, souris, collage, écran secondaire, clavier étendu
      stdout.write("\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1004l\x1b[<u\x1b[?1049l\x1b[0m\r\n");
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
    };
    s.on("connect", () => {
      send({ cmd: "attach", secret: st.secret, pid: process.pid, ...size() });
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.setEncoding("utf8");
      stdin.on("data", (data) => send({ cmd: "input", data: String(data) }));
      stdin.resume();
      stdout.on("resize", () => send({ cmd: "resize", ...size() }));
    });
    readline.createInterface({ input: s }).on("line", (line) => {
      const m = JSON.parse(line) as { out?: string; exit?: number };
      if (m.out !== undefined) stdout.write(m.out);
      if (m.exit !== undefined) code = m.exit;
    });
    s.on("error", () => {});
    s.on("close", () => {
      restore();
      resolve(code);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await attach(process.argv[2] ?? "");
  process.exit(0); // 0 : Windows Terminal ferme l'onglet tout seul
}
