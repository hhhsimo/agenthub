// Chemins, programmes et réglages partagés par les scripts. Aucune dépendance : marche avant `npm ci`.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SERVER = path.join(ROOT, "server");
export const HUB = path.join(ROOT, "hub");
export const ENV_FILE = path.join(SERVER, ".env");
export const CONFIG_FILE = path.join(SERVER, "config.json");
export const LOG_DIR = path.join(SERVER, "logs");
export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
const EXE = IS_WIN ? ".exe" : "";

/** Programme trouvé dans le PATH ou les dossiers habituels (chemin complet), sinon undefined. */
export function which(name, extra = []) {
  const home = os.homedir();
  const usual = IS_WIN
    ? [path.join(home, ".local", "bin"), path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WinGet", "Links"), path.join(process.env.ProgramFiles ?? "", "Tailscale")]
    : [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  if (IS_MAC && name === "tailscale") usual.push("/Applications/Tailscale.app/Contents/MacOS");
  const names = IS_MAC && name === "tailscale" ? ["tailscale", "Tailscale"] : [name];
  for (const d of [...extra, ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter), ...usual].filter(Boolean)) {
    for (const n of names) {
      const p = path.join(d, n + EXE);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* pas ici */
      }
    }
  }
  return undefined;
}

/** Lance un programme et rend sa sortie (jamais d'exception). */
export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, ...opts });
  return { ok: r.status === 0, code: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

/** npm lancé par le node courant : évite npm.cmd, que Windows refuse de lancer sans shell. */
export function npmCommand() {
  const dir = path.dirname(process.execPath);
  const cli = [
    process.env.npm_execpath,
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(dir, "..", "libexec", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((p) => p && /npm-cli\.js$/.test(p) && fs.existsSync(p));
  return cli ? [process.execPath, [cli]] : ["npm", []];
}

/** Commande npm dans un dossier ; la sortie n'est montrée qu'en cas d'échec. */
export function npm(args, cwd) {
  const [cmd, pre] = npmCommand();
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, [...pre, ...args], { cwd, env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`npm ${args.join(" ")} (${path.basename(cwd)})\n${out.slice(-3000)}`))));
  });
}

/** .env du serveur → objet (sans toucher à process.env). */
export function readEnv() {
  const env = {};
  try {
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch {
    /* pas encore installé */
  }
  return env;
}

/** Fixe une variable du .env, en gardant le reste du fichier (commentaires compris). */
export function setEnv(key, value) {
  let s = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : fs.readFileSync(path.join(SERVER, ".env.example"), "utf8");
  const line = `${key}=${value}`;
  const re = new RegExp(`^#?\\s*${key}=.*$`, "m");
  s = re.test(s) ? s.replace(re, () => line) : `${s.trimEnd()}\n${line}\n`;
  fs.writeFileSync(ENV_FILE, s, { mode: 0o600 });
}

export const port = () => Number(readEnv().PORT || 8787);

/** Adresses de la machine : Tailscale d'abord, puis réseau local. */
export function addresses() {
  const list = [];
  for (const nets of Object.values(os.networkInterfaces()))
    for (const i of nets ?? []) {
      if (i.family !== "IPv4" || i.internal || i.address.startsWith("169.254.")) continue;
      const [a, b] = i.address.split(".").map(Number);
      list.push({ address: i.address, tailscale: a === 100 && b >= 64 && b <= 127 });
    }
  return list.sort((x, y) => Number(y.tailscale) - Number(x.tailscale));
}

/** Le serveur répond-il sur cette machine ? (127.0.0.1 peut appartenir à un autre programme : le champ contractVersion fait foi) */
export async function health(p = port(), timeout = 2000) {
  for (const host of ["127.0.0.1", ...addresses().map((a) => a.address)]) {
    try {
      const r = await fetch(`http://${host}:${p}/api/health`, { signal: AbortSignal.timeout(timeout) });
      const j = await r.json();
      if (j?.contractVersion) return j;
    } catch {
      /* adresse suivante */
    }
  }
  return undefined;
}

export async function waitHealth(ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const h = await health(port(), 1000);
    if (h) return h;
    await new Promise((r) => setTimeout(r, 400));
  }
  return undefined;
}

/** https://machine.tailnet.ts.net si `tailscale serve` publie déjà notre port. */
export function tailscaleUrl(p = port()) {
  const ts = which("tailscale");
  if (!ts) return undefined;
  const st = run(ts, ["serve", "status", "--json"], { timeout: 5000 });
  try {
    for (const [hostPort, web] of Object.entries(JSON.parse(st.out).Web ?? {})) {
      const target = web?.Handlers?.["/"]?.Proxy ?? "";
      if (new RegExp(`:${p}/?$`).test(target)) return `https://${hostPort.replace(/:443$/, "")}`;
    }
  } catch {
    /* pas de service publié */
  }
  return undefined;
}
