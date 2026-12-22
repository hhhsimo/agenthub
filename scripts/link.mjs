// Affiche l'adresse de connexion et son QR code. Usage : npm run link
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { addresses, health, port, readEnv, SERVER, tailscaleUrl } from "./lib/env.mjs";
import { bold, cyan, dim, fail, info, t, warn } from "./lib/ui.mjs";

export async function showLink() {
  const token = readEnv().AGENT_HUB_TOKEN;
  if (!token) {
    fail(t("pas encore installé : lance d'abord `npm run setup`", "not installed yet: run `npm run setup` first"));
    return false;
  }
  const p = port();
  const link = (base) => `${base}/#/connect?token=${encodeURIComponent(token)}`;
  const https = tailscaleUrl(p);
  const nets = addresses();
  const phone = https ?? (nets[0] ? `http://${nets[0].address}:${p}` : undefined);

  console.log(`\n  ${bold(t("Sur cette machine", "On this computer"))}\n  ${cyan(link(`http://localhost:${p}`))}`);
  if (phone) {
    console.log(`\n  ${bold(t("Sur le téléphone ou la tablette", "On your phone or tablet"))}\n  ${cyan(link(phone))}\n`);
    try {
      const uqr = createRequire(path.join(SERVER, "package.json")).resolve("uqr");
      const { renderUnicodeCompact } = await import(pathToFileURL(uqr).href);
      console.log(renderUnicodeCompact(link(phone), { border: 1 }).replace(/^/gm, "  "));
    } catch {
      info(t("(QR code indisponible : lance `npm run build`)", "(no QR code: run `npm run build`)"));
    }
  }
  console.log();
  warn(t("Ce lien contient ton token : il donne le contrôle de cette machine. Ne le partage pas.", "This link contains your token: it gives control of this computer. Do not share it."));
  if (!https)
    info(t("En http://, le téléphone n'a ni dictée ni notifications (le navigateur exige HTTPS) : voir « Accès à distance » dans le README.", "Over http://, phones get no dictation and no notifications (browsers require HTTPS): see “Remote access” in the README."));
  if (!(await health(p))) warn(t(`le serveur ne répond pas sur le port ${p} : \`npm start\` ou \`npm run service -- start\``, `the server is not answering on port ${p}: \`npm start\` or \`npm run service -- start\``));
  console.log(dim(""));
  return true;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exit((await showLink()) ? 0 : 1);
