// Lance le serveur dans ce terminal (Ctrl+C pour arrêter) : npm start
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ENV_FILE, SERVER } from "./lib/env.mjs";
import { fail, showBanner, t } from "./lib/ui.mjs";

const entry = path.join(SERVER, "dist", "index.js");
if (!fs.existsSync(ENV_FILE) || !fs.existsSync(entry)) {
  fail(t("pas encore installé : lance d'abord `npm run setup`", "not installed yet: run `npm run setup` first"));
  process.exit(1);
}
showBanner();
const p = spawn(process.execPath, [entry], { cwd: SERVER, stdio: "inherit" });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {}); // le serveur reçoit le signal et s'arrête proprement
p.on("exit", (code) => process.exit(code ?? 0));
