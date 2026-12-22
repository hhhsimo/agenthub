// Affichage et questions des scripts. Français si le système est en français, anglais sinon (AGENTHUB_LANG=fr|en).
import { createInterface } from "node:readline/promises";
import { banner } from "./logo.mjs";

export const color = !process.env.NO_COLOR && (process.stdout.isTTY || !!process.env.FORCE_COLOR);
const c = (n) => (s) => (color ? `\x1b[${n}m${s}\x1b[0m` : String(s));
export const bold = c(1), dim = c(2), green = c(32), yellow = c(33), red = c(31), cyan = c(36);

const locale = process.env.AGENTHUB_LANG || process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
export const FR = /^fr/i.test(/^(|C|POSIX)(\.|$)/i.test(locale) ? Intl.DateTimeFormat().resolvedOptions().locale : locale);
/** t("texte français", "English text") */
export const t = (fr, en) => (FR ? fr : en);

export const showBanner = () => console.log(`\n${banner(color)}\n`);
export const step = (s) => console.log(`\n${cyan("›")} ${bold(s)}`);
export const ok = (s) => console.log(`  ${green("✓")} ${s}`);
export const warn = (s) => console.log(`  ${yellow("!")} ${s}`);
export const fail = (s) => console.log(`  ${red("✗")} ${s}`);
export const info = (s) => console.log(`  ${dim(s)}`);

export const interactive = !!process.stdin.isTTY && !process.argv.includes("--yes") && !process.env.CI;

async function question(q) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => (console.log(), process.exit(130)));
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
}

/** Question ouverte ; sans clavier (ou avec --yes) : la réponse par défaut. */
export async function ask(q, def = "") {
  if (!interactive) return def;
  return (await question(`  ${q}${def ? dim(` [${def}]`) : ""} `)) || def;
}

/** Oui/non ; sans clavier (ou avec --yes) : `unattended`. */
export async function confirm(q, def = true, unattended = def) {
  if (!interactive) return unattended;
  const a = (await question(`  ${q} ${dim(def ? t("[O/n]", "[Y/n]") : t("[o/N]", "[y/N]"))} `)).toLowerCase();
  return a ? /^(o|oui|y|yes)$/.test(a) : def;
}
