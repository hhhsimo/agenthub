// Service agenthub : démarre avec la session de l'utilisateur, redémarre en cas de plantage.
//   macOS : LaunchAgent (launchd). Windows : raccourci dans le dossier Démarrage + superviseur sans fenêtre.
// Usage : npm run service -- install | uninstall | start | stop | restart | status | logs
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENV_FILE, health, IS_MAC, IS_WIN, LOG_DIR, ROOT, run, SERVER, waitHealth } from "./lib/env.mjs";
import { fail, info, ok, t, warn } from "./lib/ui.mjs";

const ENTRY = path.join(SERVER, "dist", "index.js");
const LOG = path.join(LOG_DIR, "agent-hub.log");
const SELF = fileURLToPath(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- macOS ---------- */
const LABEL = "agenthub.server";
const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const domain = () => `gui/${process.getuid()}`;
const xml = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

function plist() {
  const PATH = [path.join(os.homedir(), ".local", "bin"), path.dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const env = { PATH, HOME: os.homedir(), USER: os.userInfo().username, SHELL: process.env.SHELL || "/bin/zsh", LANG: /UTF-?8/i.test(process.env.LANG ?? "") ? process.env.LANG : "en_US.UTF-8" };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(ENTRY)}</string></array>
  <key>WorkingDirectory</key><string>${xml(SERVER)}</string>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(LOG)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG)}</string>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
`;
}

const mac = {
  installed: () => fs.existsSync(PLIST),
  async install() {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    fs.writeFileSync(PLIST, plist());
    await this.stop();
    await this.start();
  },
  async uninstall() {
    await this.stop();
    fs.rmSync(PLIST, { force: true });
  },
  async start() {
    for (let i = 0; i < 10; i++) {
      const r = run("launchctl", ["bootstrap", domain(), PLIST]);
      if (r.ok || run("launchctl", ["print", `${domain()}/${LABEL}`]).ok) break;
      await sleep(500); // l'arrêt précédent n'est pas tout à fait terminé
    }
    run("launchctl", ["kickstart", `${domain()}/${LABEL}`]);
  },
  async stop() {
    run("launchctl", ["bootout", `${domain()}/${LABEL}`]);
  },
};

/* ---------- Windows ---------- */
const SHORTCUT = path.join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "agenthub.lnk");
const PIPE = `\\\\.\\pipe\\agenthub-service-${createHash("sha256").update(ROOT.toLowerCase()).digest("hex").slice(0, 16)}`;
const CONHOST = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
const HIDDEN_ARGS = `--headless "${process.execPath}" "${SELF}" supervise`;

/** Ordre au superviseur ; undefined s'il ne tourne pas. */
const tell = (order) =>
  new Promise((resolve) => {
    const s = net.connect(PIPE);
    let out = "";
    s.on("connect", () => s.write(order + "\n"));
    s.on("data", (d) => (out += d));
    s.on("error", () => resolve(undefined));
    s.on("close", () => resolve(out.trim() || undefined));
  });
const powershell = (script, env = {}) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { env: { ...process.env, ...env } });

const win = {
  installed: () => fs.existsSync(SHORTCUT),
  async install() {
    // valeurs passées par variables d'environnement : aucun guillemet à échapper dans le script
    const r = powershell("$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AH_LNK); $s.TargetPath = $env:AH_EXE; $s.Arguments = $env:AH_ARGS; $s.WorkingDirectory = $env:AH_DIR; $s.WindowStyle = 7; $s.Description = 'agenthub'; $s.Save()", { AH_LNK: SHORTCUT, AH_EXE: CONHOST, AH_ARGS: HIDDEN_ARGS, AH_DIR: SERVER });
    if (!r.ok) throw new Error(r.err || "shortcut");
    await this.stop();
    await this.start();
  },
  async uninstall() {
    await this.stop();
    fs.rmSync(SHORTCUT, { force: true });
  },
  async start() {
    if (await tell("status")) return;
    // Start-Process : le superviseur ne dépend plus de cette fenêtre
    const r = powershell("Start-Process -FilePath $env:AH_EXE -ArgumentList $env:AH_ARGS -WorkingDirectory $env:AH_DIR -WindowStyle Hidden", { AH_EXE: CONHOST, AH_ARGS: HIDDEN_ARGS, AH_DIR: SERVER });
    if (!r.ok) throw new Error(r.err || "Start-Process");
  },
  async stop() {
    if (!(await tell("stop"))) return;
    for (let i = 0; i < 60 && (await tell("status")); i++) await sleep(250);
  },
};

/** Superviseur Windows : lance le serveur, écrit son journal, le relance s'il tombe, obéit aux ordres du canal. */
function supervise() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  let child, stopping = false, crashes = 0, startedAt = 0;
  const log = (s) => fs.appendFileSync(LOG, `[service] ${new Date().toISOString()} ${s}\n`);
  const start = () => {
    try {
      if (fs.statSync(LOG).size > 20 * 1024 * 1024) fs.renameSync(LOG, `${LOG}.1`);
    } catch {
      /* pas encore de journal */
    }
    const fd = fs.openSync(LOG, "a");
    startedAt = Date.now();
    child = spawn(process.execPath, [ENTRY], { cwd: SERVER, stdio: ["ignore", fd, fd, "ipc"], windowsHide: true });
    fs.closeSync(fd);
    child.on("error", (e) => log(e.message));
    child.on("exit", (code) => {
      if (stopping) return process.exit(0);
      crashes = Date.now() - startedAt > 60_000 ? 1 : crashes + 1;
      const wait = Math.min(60, 2 ** crashes);
      log(`serveur arrêté (code ${code}), relance dans ${wait} s`);
      setTimeout(start, wait * 1000);
    });
  };
  const control = net.createServer((s) => {
    s.on("error", () => {});
    s.once("data", (d) => {
      const order = String(d).trim();
      s.end(`ok ${child?.pid ?? 0}\n`);
      if (order !== "stop" || stopping) return;
      stopping = true;
      if (!child || child.exitCode !== null) return process.exit(0);
      child.send("shutdown", () => {});
      setTimeout(() => (child.kill(), process.exit(0)), 12_000).unref();
    });
  });
  control.on("error", () => process.exit(0)); // un superviseur tourne déjà
  control.listen(PIPE, start);
}

/* ---------- commandes ---------- */
export const service = IS_MAC ? mac : IS_WIN ? win : undefined;

export async function serviceCommand(cmd) {
  if (!service) return fail(t("service : macOS et Windows seulement (ailleurs : `npm start`)", "service: macOS and Windows only (elsewhere: `npm start`)")), false;
  if (["install", "start", "restart"].includes(cmd) && !(fs.existsSync(ENTRY) && fs.existsSync(ENV_FILE)))
    return fail(t("pas encore installé : lance d'abord `npm run setup`", "not installed yet: run `npm run setup` first")), false;
  if (["start", "restart"].includes(cmd) && !service.installed()) return fail(t("service non installé : `npm run service -- install`", "service not installed: `npm run service -- install`")), false;
  switch (cmd) {
    case "restart":
      await service.stop();
    // eslint-disable-next-line no-fallthrough
    case "start":
    case "install":
      await service[cmd === "install" ? "install" : "start"]();
      if (await waitHealth()) return ok(t("agenthub tourne", "agenthub is running")), true;
      return fail(t(`le serveur ne répond pas ; journal : ${LOG}`, `the server is not answering; log: ${LOG}`)), false;
    case "stop":
    case "uninstall":
      await service[cmd]();
      return ok(cmd === "stop" ? t("arrêté", "stopped") : t("retiré du démarrage", "removed from startup")), true;
    case "status": {
      const h = await health();
      (service.installed() ? ok : info)(service.installed() ? t("démarre avec ta session", "starts when you log in") : t("ne démarre pas tout seul", "does not start automatically"));
      (h ? ok : warn)(h ? t(`en marche (contrat ${h.contractVersion})`, `running (contract ${h.contractVersion})`) : t("arrêté", "stopped"));
      return !!h;
    }
    case "logs":
      try {
        console.log(fs.readFileSync(LOG, "utf8").split("\n").slice(-80).join("\n"));
      } catch {
        info(t("aucun journal", "no log yet"));
      }
      return true;
    default:
      console.log("npm run service -- install | uninstall | start | stop | restart | status | logs");
      return false;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "supervise") supervise();
  else process.exit((await serviceCommand(process.argv[2]).catch((e) => (fail(e.message), false))) ? 0 : 1);
}
