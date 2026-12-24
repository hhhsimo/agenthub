// Choix des assistants IA proposés par agenthub : npm run agents   (aussi une étape de `npm run setup`)
// Options : --agents claude,gemini,codex,hermes (sans question ; le premier est celui du lancement rapide)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_FILE, IS_WIN, npmCommand, readEnv, run, which } from "./lib/env.mjs";
import { ask, bold, confirm, info, interactive, ok, showBanner, step, t, warn } from "./lib/ui.mjs";

const script = (sh, ps) => (IS_WIN ? { show: `irm ${ps} | iex`, cmd: ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${ps} | iex`]] } : { show: `curl -fsSL ${sh} | bash`, cmd: ["bash", ["-c", `curl -fsSL ${sh} | bash`]] });

/** Codex installé par npm sous Windows : `codex.cmd` ne se lance pas directement, le vrai programme est dans le paquet. */
function findCodex() {
  const direct = which("codex");
  if (direct || !IS_WIN) return direct;
  // Le dossier global de npm varie (nvm, préfixe choisi…) : c'est celui qui contient codex.cmd, donc dans le PATH.
  const dirs = [...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter), path.join(process.env.APPDATA ?? "", "npm")].filter(Boolean);
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const name = `codex-win32-${process.arch}`;
  return dirs
    .map((d) => path.join(d, "node_modules", "@openai"))
    .flatMap((d) => [path.join(d, "codex", "node_modules", "@openai", name), path.join(d, name)])
    .map((d) => path.join(d, "vendor", triple, "bin", "codex.exe"))
    .find((p) => fs.existsSync(p));
}

/** `install` : commande officielle de l'éditeur, lancée seulement après accord. `login` : à taper une fois dans un terminal. */
export const AGENTS = [
  {
    id: "claude", name: "Claude Code", company: "Anthropic", login: "claude", signedIn: () => undefined,
    find: () => readEnv().CLAUDE_PATH || which("claude"),
    install: script("https://claude.ai/install.sh", "https://claude.ai/install.ps1"),
  },
  {
    id: "gemini", name: "Gemini (Antigravity CLI)", company: "Google", login: "agy login", signedIn: (bin) => run(bin, ["login", "--status"], { timeout: 20_000 }).code !== 1,
    find: () => readEnv().AGY_BIN || which("agy", IS_WIN ? [path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin")] : []),
    install: script("https://antigravity.google/cli/install.sh", "https://antigravity.google/cli/install.ps1"),
  },
  {
    id: "codex", name: "Codex (ChatGPT)", company: "OpenAI", login: "codex login", signedIn: (bin) => run(bin, ["login", "status"], { timeout: 20_000 }).code !== 1,
    find: () => readEnv().CODEX_BIN || findCodex(),
    install: { show: "npm install -g @openai/codex", cmd: ((c) => [c[0], [...c[1], "install", "-g", "@openai/codex"]])(npmCommand()) },
  },
  {
    id: "hermes", name: t("Modèles locaux (Hermes et LM Studio)", "Local models (Hermes and LM Studio)"), login: "", signedIn: () => undefined,
    find: () => readEnv().HERMES_BIN || which("hermes"),
    guide: "https://github.com/NousResearch/hermes-agent",
  },
];

export const readConfig = () => JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
/** Même règle que le serveur quand rien n'est choisi : Claude, et les autres s'ils sont installés. */
export const enabledAgents = () => {
  const chosen = fs.existsSync(CONFIG_FILE) ? readConfig().engines : undefined;
  const known = Array.isArray(chosen) ? chosen.filter((id) => AGENTS.some((a) => a.id === id)) : [];
  return known.length ? known : AGENTS.filter((a) => a.id === "claude" || a.find()).map((a) => a.id);
};

export async function chooseAgents(list) {
  const before = enabledAgents();
  let chosen = [];
  if (list) {
    chosen = [...new Set(list.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
    const bad = chosen.filter((id) => !AGENTS.some((a) => a.id === id));
    if (bad.length) throw new Error(t(`assistant inconnu : ${bad.join(", ")} (possibles : ${AGENTS.map((a) => a.id).join(", ")})`, `unknown assistant: ${bad.join(", ")} (possible: ${AGENTS.map((a) => a.id).join(", ")})`));
  } else if (!interactive) chosen = before;
  else {
    info(t("Un seul suffit. Tu pourras changer avec `npm run agents`.", "One is enough. You can change this later with `npm run agents`."));
    for (const a of AGENTS) {
      const found = !!a.find();
      if (await confirm(`${a.name}${found ? t(" (installé)", " (installed)") : ""}${t(" ?", "?")}`, before.includes(a.id))) chosen.push(a.id);
    }
    if (!chosen.length) {
      warn(t("aucun choisi : Claude Code gardé", "none selected: keeping Claude Code"));
      chosen = ["claude"];
    }
    if (chosen.length > 1) {
      const first = (await ask(t(`Lequel lancer par défaut (${chosen.join(", ")}) ?`, `Which one to launch by default (${chosen.join(", ")})?`), before.find((id) => chosen.includes(id)) ?? chosen[0])).toLowerCase();
      if (chosen.includes(first)) chosen = [first, ...chosen.filter((id) => id !== first)];
    }
  }
  if (!chosen.length) chosen = ["claude"];

  for (const id of chosen) {
    const a = AGENTS.find((x) => x.id === id);
    let bin = a.find();
    if (!bin && a.install) {
      warn(t(`${a.name} n'est pas installé. Commande officielle : ${a.install.show}`, `${a.name} is not installed. Official command: ${a.install.show}`));
      // Jamais sans accord : c'est un programme d'un autre éditeur.
      if (await confirm(t(`Installer ${a.name} maintenant ?`, `Install ${a.name} now?`), true, false)) {
        spawnSync(a.install.cmd[0], a.install.cmd[1], { stdio: "inherit" });
        bin = a.find();
        if (!bin) warn(t("introuvable après l'installation : ouvre un nouveau terminal et relance `npm run agents`", "not found after installing: open a new terminal and run `npm run agents` again"));
      } else if (id === "claude") info(t("la copie livrée avec le SDK sera utilisée", "the copy bundled with the SDK will be used"));
    } else if (!bin) warn(t(`${a.name} : à installer, voir ${a.guide}`, `${a.name}: to install, see ${a.guide}`));
    if (!bin) continue;
    ok(`${a.name} ${run(bin, ["--version"], { timeout: 15_000 }).out.split("\n")[0]}`);
    if (a.signedIn(bin) === false) info(t(`pas encore connecté : lance ${bold(a.login)} dans un terminal (compte ${a.company})`, `not signed in yet: run ${bold(a.login)} in a terminal (${a.company} account)`));
  }
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...readConfig(), engines: chosen }, null, 2) + "\n");
  ok(t(`assistants proposés : ${chosen.join(", ")}`, `assistants offered: ${chosen.join(", ")}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  showBanner();
  if (!fs.existsSync(CONFIG_FILE)) {
    warn(t("pas encore configuré : npm run setup", "not set up yet: npm run setup"));
    process.exit(1);
  }
  step(t("Quels assistants IA veux-tu utiliser ?", "Which AI assistants do you want to use?"));
  const i = process.argv.indexOf("--agents");
  await chooseAgents(i > 0 ? process.argv[i + 1] : undefined).catch((e) => (warn(e.message), process.exit(1)));
}
