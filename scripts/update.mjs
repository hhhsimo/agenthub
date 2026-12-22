// Met à jour agenthub : npm run update. Jamais automatique : c'est toi qui décides quand du nouveau code s'exécute.
import { build } from "./build.mjs";
import { ROOT, run } from "./lib/env.mjs";
import { service, serviceCommand } from "./service.mjs";
import { fail, info, ok, step, t } from "./lib/ui.mjs";

step(t("Mise à jour", "Update"));
const before = run("git", ["rev-parse", "HEAD"], { cwd: ROOT }).out;
const pull = run("git", ["pull", "--ff-only"], { cwd: ROOT });
if (!pull.ok) {
  fail(pull.err || pull.out);
  process.exit(1);
}
const after = run("git", ["rev-parse", "HEAD"], { cwd: ROOT }).out;
if (before === after && !process.argv.includes("--force")) {
  ok(t("déjà à jour", "already up to date"));
  process.exit(0);
}
info(run("git", ["log", "--oneline", "--no-decorate", `${before}..${after}`], { cwd: ROOT }).out.split("\n").slice(0, 15).join("\n  "));
await build().catch((e) => (fail(e.message), process.exit(1)));
if (service?.installed()) await serviceCommand("restart");
