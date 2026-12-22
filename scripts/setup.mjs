// Installation guidée : npm run setup   (peut être relancée sans risque : garde le token et les réglages existants)
// Options : --yes (tout par défaut) --projects <dossier> --port <n> --voice --no-service
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { build } from "./build.mjs";
import { CONFIG_FILE, ENV_FILE, health, IS_MAC, IS_WIN, port, readEnv, run, setEnv, tailscaleUrl, which } from "./lib/env.mjs";
import { ask, bold, confirm, fail, info, ok, showBanner, step, t, warn } from "./lib/ui.mjs";
import { showLink } from "./link.mjs";
import { service, serviceCommand } from "./service.mjs";
import { installVoice } from "./voice.mjs";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const value = (f) => (has(f) ? args[args.indexOf(f) + 1] : undefined);
const home = os.homedir();
const expand = (p) => path.resolve(p.replace(/^~(?=$|[\\/])/, home));

async function main() {
  showBanner();

  /* ---------- 1. prérequis ---------- */
  step(t("Vérifications", "Checks"));
  if (Number(process.versions.node.split(".")[0]) < 22) {
    fail(t(`Node.js 22 ou plus récent est nécessaire (ici ${process.version}) : https://nodejs.org`, `Node.js 22 or later is required (found ${process.version}): https://nodejs.org`));
    return 1;
  }
  ok(`Node.js ${process.version}`);
  if (!IS_MAC && !IS_WIN) warn(t("système non testé : macOS et Windows sont pris en charge", "untested system: macOS and Windows are supported"));
  const claude = which("claude");
  if (claude) ok(`Claude Code ${run(claude, ["--version"], { timeout: 15_000 }).out}`);
  else {
    warn(t("Claude Code n'est pas installé : la copie livrée avec le SDK sera utilisée. Recommandé :", "Claude Code is not installed: the copy bundled with the SDK will be used. Recommended:"));
    info(IS_WIN ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash");
  }

  /* ---------- 2. réglages ---------- */
  step(t("Réglages", "Settings"));
  const old = readEnv();
  if ((old.AGENT_HUB_TOKEN ?? "").length >= 16) ok(t("token existant gardé", "existing token kept"));
  else {
    setEnv("AGENT_HUB_TOKEN", randomBytes(32).toString("base64url"));
    ok(t("token d'accès créé (server/.env)", "access token created (server/.env)"));
  }
  await choosePort();

  if (!fs.existsSync(CONFIG_FILE)) {
    const guess = ["Projects", "Projets", "Developer", "code", "dev", "src", path.join("source", "repos"), path.join("Documents", "GitHub"), "Desktop"].map((d) => path.join(home, d)).find((d) => fs.existsSync(d)) ?? home;
    let dir = expand(value("--projects") ?? (await ask(t("Dossier qui contient tes projets :", "Folder that contains your projects:"), guess)));
    if (!fs.existsSync(dir)) {
      warn(t(`${dir} n'existe pas ; ${guess} utilisé`, `${dir} does not exist; using ${guess}`));
      dir = guess;
    }
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [], projectRoots: [dir], defaultPermissionMode: "default", alwaysAsk: [], ignoreProcesses: [], tmuxEnabled: true, tmuxPermissionWaitSec: 120, transcribeVocabulary: [] }, null, 2) + "\n");
    ok(t(`projets : ${dir}`, `projects: ${dir}`));
  } else ok(t("server/config.json existant gardé", "existing server/config.json kept"));

  /* ---------- 3. construction ---------- */
  step(t("Installation (1 à 2 minutes)", "Installing (1 to 2 minutes)"));
  await build();

  /* ---------- 4. options ---------- */
  if (has("--voice") || (await confirm(t(`Installer la dictée vocale, sur cette machine (${IS_MAC ? "1,6 Go" : "600 Mo"}) ?`, `Install voice dictation, running on this computer (${IS_MAC ? "1.6 GB" : "600 MB"})?`), false))) {
    step(t("Dictée", "Dictation"));
    await installVoice().catch((e) => warn(`${e.message}\n    ${t("tu pourras réessayer avec `npm run voice`", "you can retry with `npm run voice`")}`));
  }

  let running = false;
  if (service && !has("--no-service") && (await confirm(t("Démarrer agenthub maintenant, et à chaque ouverture de session ?", "Start agenthub now, and every time you log in?"), true, has("--yes")))) {
    step(t("Démarrage", "Starting"));
    running = await serviceCommand("install");
    if (running && IS_WIN) await firewall();
    if (running) await https();
  }

  /* ---------- 5. connexion ---------- */
  step(t("C'est prêt", "Ready"));
  if (!running) info(t("Pour démarrer : npm start", "To start: npm start"));
  await showLink();
  if (IS_MAC) info(t("Pour voir l'écran du Mac depuis le téléphone : Réglages Système → Confidentialité et sécurité → Enregistrement de l'écran → autoriser « node ».", "To see the Mac's screen from your phone: System Settings → Privacy & Security → Screen Recording → allow “node”."));
  info(t(`Aide : ${bold("npm run doctor")}`, `Help: ${bold("npm run doctor")}`));
  return 0;
}

const isFree = (p) =>
  new Promise((r) => {
    const s = net.createServer().once("error", () => r(false));
    s.listen(p, "0.0.0.0", () => s.close(() => r(true)));
  });
const answers = (p) => new Promise((r) => { const c = net.connect(p, "127.0.0.1"); c.on("connect", () => (c.destroy(), r(true))); c.on("error", () => r(false)); });

/** Garde le port déjà choisi ; sinon 8787, ou le premier libre au-dessus. */
async function choosePort() {
  const asked = Number(value("--port"));
  if (asked) return setEnv("PORT", asked);
  if (service?.installed() && (await health(port()))) return;
  let p = port();
  while (!(await isFree(p)) || (await answers(p))) p++;
  if (p !== port()) info(t(`port ${port()} déjà pris : ${p} utilisé`, `port ${port()} is taken: using ${p}`));
  setEnv("PORT", p);
}

/** Windows : le pare-feu bloque les autres appareils tant qu'aucune règle n'existe. Demande l'accord (fenêtre UAC). */
async function firewall() {
  if (!(await confirm(t("Autoriser ton téléphone à joindre ce PC (règle de pare-feu, réseau local et Tailscale seulement) ?", "Allow your phone to reach this PC (firewall rule, local network and Tailscale only)?"), true, false))) return;
  const rule = `Remove-NetFirewallRule -DisplayName 'agenthub' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'agenthub' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port()} -RemoteAddress LocalSubnet,100.64.0.0/10`;
  const encoded = Buffer.from(rule, "utf16le").toString("base64");
  const r = run("powershell.exe", ["-NoProfile", "-Command", `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'`]);
  (r.ok ? ok : warn)(r.ok ? t("pare-feu réglé", "firewall configured") : t("règle non créée (autorisation refusée)", "rule not created (permission denied)"));
}

/** HTTPS par Tailscale : nécessaire au téléphone pour la dictée, les notifications et l'installation comme appli. */
async function https() {
  const ts = which("tailscale");
  if (!ts || tailscaleUrl()) return;
  if (!(await confirm(t("Publier agenthub en HTTPS sur ton réseau Tailscale (tes appareils seulement) ?", "Publish agenthub over HTTPS on your Tailscale network (your devices only)?"), true, false))) return;
  const taken = run(ts, ["serve", "status", "--json"], { timeout: 5000 }).out;
  if (/"Web"/.test(taken) && !(await confirm(t("Tailscale publie déjà autre chose : remplacer ?", "Tailscale already serves something else: replace it?"), false, false))) return;
  const r = run(ts, ["serve", "--bg", `http://127.0.0.1:${port()}`], { timeout: 20_000 });
  (tailscaleUrl() ? ok : warn)(tailscaleUrl() ?? (r.err || r.out || "tailscale serve ?"));
}

main().then(
  (code) => process.exit(code),
  (e) => (fail(e.message), process.exit(1)),
);
