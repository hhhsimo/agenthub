// Diagnostic, à joindre à un rapport de bug : npm run doctor. N'affiche ni token, ni chemin personnel, ni adresse.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENV_FILE, health, IS_MAC, IS_WIN, port, readEnv, run, SERVER, tailscaleUrl, which } from "./lib/env.mjs";
import { service } from "./service.mjs";
import { fail, info, ok, showBanner, t, warn } from "./lib/ui.mjs";

showBanner();
const line = (good, yes, no) => (good ? ok(yes) : no && warn(no));
info(`${os.platform()} ${os.release()} ${os.arch()} · node ${process.version}`);
line(Number(process.versions.node.split(".")[0]) >= 22, "Node.js ≥ 22", t("Node.js 22 ou plus récent est nécessaire", "Node.js 22 or later is required"));
const claude = readEnv().CLAUDE_PATH || which("claude");
line(claude, `Claude Code ${claude ? run(claude, ["--version"], { timeout: 15_000 }).out : ""}`, t("Claude Code non installé : la copie livrée avec le SDK sera utilisée", "Claude Code not installed: the copy bundled with the SDK is used"));
line(fs.existsSync(ENV_FILE), t("configuré", "configured"), t("pas configuré : npm run setup", "not configured: npm run setup"));
line(fs.existsSync(path.join(SERVER, "dist", "index.js")) && fs.existsSync(path.join(SERVER, "hub-dist", "index.html")), t("serveur et app construits", "server and app built"), t("à construire : npm run build", "not built: npm run build"));
line(service?.installed(), t("démarre avec la session", "starts at login"), t("pas de démarrage automatique : npm run service -- install", "no automatic start: npm run service -- install"));
const h = await health();
if (h) ok(t(`répond sur le port ${port()} (contrat ${h.contractVersion}) : ${JSON.stringify(h.features)}`, `answers on port ${port()} (contract ${h.contractVersion}): ${JSON.stringify(h.features)}`));
else fail(t(`ne répond pas sur le port ${port()}`, `no answer on port ${port()}`));
if (!IS_WIN) line(which("tmux"), "tmux", t("tmux absent : terminal intégré utilisé", "no tmux: built-in terminal used"));
line(which("ffmpeg") && fs.existsSync(path.join(SERVER, "models")), t("dictée installée", "dictation installed"), t("dictée non installée : npm run voice", "dictation not installed: npm run voice"));
line(tailscaleUrl(), t("HTTPS par Tailscale", "HTTPS through Tailscale"), t("pas de HTTPS (dictée et notifications indisponibles sur téléphone)", "no HTTPS (no dictation or notifications on phones)"));
if (IS_MAC) info(t("capture d'écran : Réglages Système → Confidentialité et sécurité → Enregistrement de l'écran → node", "screen view: System Settings → Privacy & Security → Screen Recording → node"));
