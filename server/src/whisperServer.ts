import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { env } from "./config.js";
import { IS_WIN } from "./platform.js";
import { tr } from "./i18n.js";

const run = promisify(execFile);

/**
 * whisper-server persistant (modèle gardé en mémoire), sur une socket Unix (macOS) ou un port de 127.0.0.1 (Windows) :
 * ~0,5 s par dictée au lieu de ~1,1 s avec whisper-cli (qui recharge 1,6 Go à chaque appel).
 * Relancé automatiquement s'il s'arrête. Chemin court obligatoire (sockets Unix ≤ 104 caractères).
 */

export const WHISPER_SOCKET = path.join(env.dataDir, "whisper.sock");
/** Windows : port libre choisi à chaque démarrage, et pid du dernier serveur lancé (pour arrêter un orphelin). */
let port = 0;
const PID_FILE = path.join(env.dataDir, "whisper.pid");

let child: ChildProcess | undefined;
let ready = false;
let stopping = false;
let restarts = 0;
type Log = (m: string) => void;
let log: Log = console.log;

export function whisperServerReady() {
  return ready && (IS_WIN || fs.existsSync(WHISPER_SOCKET));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

function portOpen(p: number): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(p, "127.0.0.1");
    c.on("connect", () => (c.destroy(), resolve(true)));
    c.on("error", () => resolve(false));
  });
}

function serverBin() {
  return env.whisperServerBin;
}

/** Tue un éventuel whisper-server orphelin d'une exécution précédente (même socket). */
async function killOrphans() {
  if (IS_WIN) {
    try {
      const pid = Number(fs.readFileSync(PID_FILE, "utf8"));
      // le pid a pu être réattribué : le nom du programme est vérifié par le filtre
      if (pid) await run("taskkill", ["/F", "/FI", `PID eq ${pid}`, "/FI", "IMAGENAME eq whisper-server.exe"], { windowsHide: true });
    } catch {
      /* aucun */
    }
    return;
  }
  try {
    await run("pkill", ["-f", `whisper-server .*--host ${WHISPER_SOCKET}`]);
  } catch {
    /* aucun */
  }
}

export async function startWhisperServer(logger: Log) {
  log = logger;
  if (!fs.existsSync(serverBin()) || !fs.existsSync(env.whisperModel)) {
    log(tr`whisper-server indisponible (${serverBin()} / ${env.whisperModel}) : repli sur whisper-cli`);
    return;
  }
  await killOrphans();
  await spawnServer();
}

async function spawnServer() {
  try {
    fs.unlinkSync(WHISPER_SOCKET);
  } catch {
    /* absent */
  }
  ready = false;
  if (IS_WIN) port = await freePort();
  const listen = IS_WIN ? ["--host", "127.0.0.1", "--port", String(port)] : ["--host", WHISPER_SOCKET];
  const args = ["-m", env.whisperModel, ...listen, "-t", String(env.whisperThreads), "-nt", "-sns", "-l", "fr"];
  const p = spawn(serverBin(), args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  child = p;
  if (IS_WIN && p.pid) fs.writeFileSync(PID_FILE, String(p.pid));
  p.on("error", (e) => log(`whisper-server : ${e.message}`));
  let tail = "";
  p.stderr?.on("data", (d) => {
    tail = (tail + d.toString()).slice(-2000);
  });
  const t0 = Date.now();
  const poll = setInterval(async () => {
    if (IS_WIN ? await portOpen(port) : fs.existsSync(WHISPER_SOCKET)) {
      if (ready || child !== p) return;
      clearInterval(poll);
      if (!IS_WIN) {
        try {
          fs.chmodSync(WHISPER_SOCKET, 0o600);
        } catch {
          /* ignoré */
        }
      }
      ready = true;
      restarts = 0;
      log(tr`whisper-server prêt en ${Date.now() - t0} ms (${path.basename(env.whisperModel)})`);
    } else if (Date.now() - t0 > 60_000) {
      clearInterval(poll);
    }
  }, 200);
  p.on("exit", (code, signal) => {
    clearInterval(poll);
    ready = false;
    if (child === p) child = undefined;
    if (stopping) return;
    const last = tail.split("\n").filter((l) => l && !l.startsWith("ggml_metal")).slice(-3).join(" | ");
    restarts++;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(restarts, 6));
    log(tr`whisper-server arrêté (code ${code ?? signal}) ${last ? `— ${last} ` : ""}: relance dans ${delay / 1000} s`);
    setTimeout(() => !stopping && void spawnServer(), delay).unref();
  });
}

process.on("exit", () => child?.kill("SIGTERM"));

export function stopWhisperServer() {
  stopping = true;
  child?.kill("SIGTERM");
  try {
    fs.unlinkSync(WHISPER_SOCKET);
  } catch {
    /* absent */
  }
}

/** Envoie un WAV 16 kHz mono au serveur. Rejette si le serveur ne répond pas (→ repli whisper-cli). */
export function inferViaServer(wav: Buffer, lang: string, prompt: string): Promise<string> {
  const boundary = `----agenthub${Date.now().toString(16)}`;
  const field = (name: string, value: string) =>
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    wav,
    Buffer.from("\r\n"),
    field("response_format", "json"),
    field("language", lang),
    ...(prompt ? [field("prompt", prompt)] : []),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        ...(IS_WIN ? { host: "127.0.0.1", port } : { socketPath: WHISPER_SOCKET }),
        path: "/inference",
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
        timeout: 5 * 60_000,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(`whisper-server HTTP ${res.statusCode} : ${data.slice(0, 200)}`));
          try {
            const j = JSON.parse(data);
            if (typeof j.text !== "string") return reject(new Error(`whisper-server : ${data.slice(0, 200)}`));
            resolve(j.text);
          } catch {
            reject(new Error(tr`whisper-server : réponse invalide ${data.slice(0, 200)}`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(tr`whisper-server : délai dépassé`)));
    req.on("error", reject);
    req.end(body);
  });
}
