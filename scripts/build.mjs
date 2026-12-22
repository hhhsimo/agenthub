// Installe les dépendances et construit le serveur et l'app. Usage : npm run build [-- --skip-install]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HUB, npm, SERVER } from "./lib/env.mjs";
import { ok, t } from "./lib/ui.mjs";

export async function build({ install = true } = {}) {
  // les deux moitiés sont indépendantes : en parallèle
  await Promise.all([
    (async () => {
      if (install) await npm(["ci", "--no-audit", "--no-fund"], SERVER);
      await npm(["run", "build"], SERVER);
      ok(t("serveur construit", "server built"));
    })(),
    (async () => {
      if (install) await npm(["ci", "--no-audit", "--no-fund"], HUB);
      await npm(["run", "build"], HUB);
      ok(t("app construite", "app built"));
    })(),
  ]);
  // remplacé d'un coup : le serveur ne sert jamais une app à moitié copiée
  const out = path.join(SERVER, "hub-dist");
  fs.rmSync(`${out}.new`, { recursive: true, force: true });
  fs.cpSync(path.join(HUB, "dist"), `${out}.new`, { recursive: true });
  fs.rmSync(out, { recursive: true, force: true });
  fs.renameSync(`${out}.new`, out);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await build({ install: !process.argv.includes("--skip-install") }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
