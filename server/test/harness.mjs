// Démarre un vrai serveur agenthub isolé : dossier personnel jetable, fausse API, aucun accès aux données de l'utilisateur.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMockAnthropic } from "./mock-anthropic.mjs";

export const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const IS_WIN = process.platform === "win32";
export const TOKEN = "token-de-test-0123456789";
const KEY = "sk-ant-test-0000000000000000000000000000";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

export async function startHub({ mux = IS_WIN ? "pty" : undefined, env: extra = {}, config = {} } = {}) {
  // realpath : sous macOS /var est un lien vers /private/var, sous Windows TEMP peut être un nom court (RUNNER~1)
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-test-")));
  const home = path.join(root, "home");
  const project = path.join(home, "code", "mon projet"); // avec une espace, exprès
  const data = path.join(root, "data");
  for (const d of [project, data, path.join(home, ".claude")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: project });
  const trust = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, projectOnboardingSeenCount: 9 };
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, theme: "dark", autoUpdates: false, numStartups: 5, customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
    projects: { [project]: trust, [project.replaceAll("\\", "/")]: trust },
  }));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{}");
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ projectRoots: [path.join(home, "code")], defaultPermissionMode: "default", tmuxPermissionWaitSec: 30, engines: ["claude", "hermes"], ...config }));
  const api = await startMockAnthropic();
  const port = await freePort();
  const claude = path.join(SERVER, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, IS_WIN ? "claude.exe" : "claude");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|AGENT_HUB|TMUX|CODEX|OPENAI)/i.test(k)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, ...(IS_WIN ? {} : { TMUX_TMPDIR: root }),
    AGENT_HUB_TOKEN: TOKEN, LANG: "fr_FR.UTF-8", AGENT_HUB_HOME: path.join(root, "hub-home"), ...(mux ? { AGENT_HUB_MUX: mux } : {}),
    PORT: String(port), HOST: "127.0.0.1", DATA_DIR: data, CONFIG_PATH: path.join(root, "config.json"),
    CLAUDE_PATH: claude, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: KEY, KEEP_AWAKE: "0", WHISPER_MODEL: path.join(root, "absent.bin"),
    DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", LMSTUDIO_URL: "http://127.0.0.1:9", ...extra,
  });
  const base = `http://127.0.0.1:${port}`;
  let log = "";
  let proc;
  const start = async () => {
    proc = spawn(process.execPath, [path.join(SERVER, "dist", "index.js")], { env, cwd: SERVER, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
    proc.stdout.on("data", (d) => (log += d));
    proc.stderr.on("data", (d) => (log += d));
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) throw new Error(`serveur arrêté : ${log.slice(-2000)}`);
      if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) return;
      await sleep(100);
    }
    throw new Error(`serveur muet : ${log.slice(-2000)}`);
  };
  const stop = async () => {
    const p = proc; // `proc` change au redémarrage : ne jamais arrêter le nouveau à la place de l'ancien
    if (!p || p.exitCode !== null) return;
    const gone = new Promise((r) => p.on("exit", r));
    if (p.connected) p.send("shutdown", () => {});
    else p.kill();
    const timer = setTimeout(() => p.kill("SIGKILL"), 10_000);
    await gone;
    clearTimeout(timer);
  };
  await start();

  const api_ = async (method, p, body, { token = TOKEN, raw = false } = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (raw) return r;
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(`${method} ${p} → ${r.status} ${JSON.stringify(j)}`), { status: r.status });
    return j;
  };
  /** Attend qu'une condition soit vraie ; sinon échoue en montrant l'état. */
  const until = async (what, fn, ms = 30_000) => {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) {
      try {
        last = await fn();
        if (last) return last;
      } catch (e) {
        last = e.message;
      }
      await sleep(150);
    }
    throw new Error(`délai dépassé : ${what} (dernier état : ${JSON.stringify(last)})`);
  };
  const h = {
    base, port, project, home, root, mock: api, call: api_, until, restart: async () => (await stop(), await start()), log: () => log,
    session: async (id) => (await api_("GET", `/api/sessions/${id}`)).session,
    texts: async (id) => (await api_("GET", `/api/sessions/${id}/messages?limit=2000`)).messages.map((m) => `${m.role}/${m.kind}: ${m.text ?? m.tool?.summary ?? m.toolResult?.content ?? ""}`),
    screen: async (id) => (await api_("GET", `/api/sessions/${id}/screen`)).text,
    status: (id, s, ms) => until(`session ${s}`, async () => { const x = await h.session(id); return x.status === s ? x : (x.status, false); }, ms),
    close: async () => {
      await stop();
      api.close();
      if (!IS_WIN && !mux) spawnSync("tmux", ["kill-server"], { env }); // serveur tmux du test seulement (TMUX_TMPDIR)
      await sleep(300);
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* Windows : un fichier encore ouvert ; le dossier temporaire sera nettoyé plus tard */
      }
    },
  };
  return h;
}
