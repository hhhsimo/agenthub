import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { env } from "../config.js";
import { findBin, HOST, IS_WIN } from "../platform.js";
import { tr } from "../i18n.js";
import type { Engine, EngineModel } from "../hermes/engines.js";
import type { PermissionMode } from "../types.js";

/** §7 decies (v0.17) — Gemini via Antigravity CLI (`agy`), toujours dans un vrai terminal. */

const run = promisify(execFile);

export const GEMINI_DIR = path.join(os.homedir(), ".gemini", "antigravity-cli");
export const GEMINI_MODES: PermissionMode[] = ["auto", "acceptEdits", "default", "plan"];

export function agyBin(): string | undefined {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  return findBin("agy", IS_WIN ? [path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin")] : []);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Réglages de cette session seulement (--settings). En mode auto, les serveurs MCP que l'utilisateur a ajoutés à `agy`
 * sont utilisables sans demande ; ses propres règles (allow / ask / deny) restent, et deny / ask passent toujours avant allow.
 */
export function geminiSettings(mode: PermissionMode): Record<string, unknown> {
  if (mode === "default") return { agentMode: "" };
  if (mode !== "auto") return {};
  const servers = Object.entries(readJson(path.join(os.homedir(), ".gemini", "config", "mcp_config.json"))?.mcpServers ?? {})
    .filter(([n, c]: [string, any]) => /^[\w.-]+$/.test(n) && c?.disabled !== true)
    .map(([n]) => `mcp(${n}/*)`);
  if (!servers.length) return {};
  const own = readJson(path.join(GEMINI_DIR, "settings.json"))?.permissions ?? {};
  const allow = [...new Set([...(Array.isArray(own.allow) ? own.allow : []), ...servers])];
  return { permissions: { ...own, allow } };
}

const SETTINGS = path.join(GEMINI_DIR, "settings.json");

/** L'utilisateur a-t-il déjà choisi « toujours » pour ce site dans Chrome ? Une règle ask ou deny passe avant. */
export function siteAllowed(site: string): boolean {
  const p = readJson(SETTINGS)?.permissions ?? {};
  const has = (l: unknown) => Array.isArray(l) && l.includes(`execute_url(${site})`);
  return has(p.allow) && !has(p.deny) && !has(p.ask);
}

/** « Toujours » sur une demande Chrome : règle ajoutée aux réglages d'agy, pour ce domaine exact seulement. */
export function allowSite(site: string) {
  if (siteAllowed(site) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site)) return;
  const cur = fs.existsSync(SETTINGS) ? readJson(SETTINGS) : {};
  if (!cur || typeof cur !== "object") return; // fichier illisible : ne pas l'écraser
  const p = cur.permissions ?? {};
  cur.permissions = { ...p, allow: [...(Array.isArray(p.allow) ? p.allow : []), `execute_url(${site})`] };
  const tmp = `${SETTINGS}.agent-hub.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS);
}

/** data/gemini-settings.json : mêmes réglages pour `agy` tapé à la main (shell/cli-tmux.zsh). */
export function writeGeminiSettingsFile() {
  try {
    fs.writeFileSync(path.join(env.dataDir, "gemini-settings.json"), JSON.stringify(geminiSettings("auto"), null, 2) + "\n");
  } catch {
    /* le wrapper lance agy sans ces réglages */
  }
}

type Info = { at: number; version?: string; signedIn: boolean; models?: EngineModel[] };
let info: Info | undefined;
let refreshing = false;

/** Version, connexion et modèles : lus en arrière-plan, pour ne jamais ralentir GET /api/engines. */
async function refresh(bin: string) {
  if (refreshing) return;
  refreshing = true;
  try {
    const sh = (args: string[]) => run(bin, args, { timeout: 25_000, cwd: os.homedir() }).then((r) => r.stdout, () => undefined);
    // Déconnecté = code 1 exactement ; un délai ou une coupure réseau ne doit pas rendre Gemini indisponible.
    const login = run(bin, ["login", "--status"], { timeout: 25_000, cwd: os.homedir() }).then(() => true, (e: { code?: unknown }) => e.code !== 1);
    const [version, signedIn, list] = await Promise.all([sh(["--version"]), login, sh(["models"])]);
    const models = (list ?? "")
      .split("\n")
      .map((l) => l.match(/^([a-z0-9][\w.-]+)\t+(.+)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => ({ id: m[1], name: m[2].trim(), loaded: true, vision: true }));
    info = {
      at: Date.now(),
      version: version?.trim() || info?.version,
      signedIn,
      models: models.length ? models : info?.models,
    };
  } finally {
    refreshing = false;
  }
}

export function geminiEngine(): Engine {
  const bin = agyBin();
  const base: Engine = {
    id: "gemini",
    name: "Gemini · Antigravity",
    available: false,
    runIn: ["terminal"],
    permissionModes: GEMINI_MODES,
    defaultPermissionMode: "auto",
  };
  if (!bin) return { ...base, reason: tr`Antigravity CLI (agy) n'est pas installé sur le ${HOST}` };
  if (!info || Date.now() - info.at > (info.signedIn && info.models ? 10 : 1) * 60_000) void refresh(bin);
  if (!info) return { ...base, available: true };
  if (!info.signedIn) return { ...base, version: info.version, reason: tr`Pas connecté : lance « ${"agy login"} » dans un terminal du ${HOST}` };
  return { ...base, available: true, version: info.version, models: info.models };
}
