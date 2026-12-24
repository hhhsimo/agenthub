import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { env, loadConfig, SERVER_ROOT } from "../config.js";
import { monitorRunning } from "../tmux/monitor.js";
import { findBin, HOST, IS_WIN } from "../platform.js";
import type { EffortLevel, PermissionMode, EngineId } from "../types.js";
import { tr } from "../i18n.js";

/** §7 quinquies (v0.9) — moteurs disponibles : Claude Code (principal) et Hermes Agent sur LM Studio. */

const run = promisify(execFile);

export type EngineModel = {
  id: string;
  name: string;
  loaded: boolean;
  vision: boolean;
  contextLength?: number;
  quantization?: string;
  arch?: string;
  sizeBytes?: number;
  cache?: "warm" | "warming"; // prompt fixe de Hermes déjà en cache dans LM Studio (démarrage rapide)
  // Claude (v0.9)
  description?: string;
  resolvedModel?: string;   // ex. "default" → "claude-opus-5-5"
  effortLevels?: EffortLevel[];
  defaultEffort?: EffortLevel;
  fastMode?: boolean;
  // Hermes (v0.10)
  reasoningOptions?: string[];
  defaultReasoning?: string;
};

export type Engine = {
  id: EngineId;
  name: string;
  available: boolean;
  reason?: string;
  version?: string;
  runIn: ("sdk" | "terminal")[];
  permissionModes: PermissionMode[];
  defaultPermissionMode: PermissionMode;
  defaultModel?: string;
  models?: EngineModel[];
};

export const HERMES_MODES: PermissionMode[] = ["default", "acceptEdits", "auto", "bypassPermissions"];

const hermesVenv = () => path.join(os.homedir(), ".hermes", "hermes-agent", "venv");

export function hermesBin(): string {
  return process.env.HERMES_BIN ?? findBin("hermes", IS_WIN ? [path.join(hermesVenv(), "Scripts")] : []) ?? path.join(os.homedir(), ".local", "bin", "hermes");
}

type HermesCfg = { defaultPermissionMode?: string; lite?: boolean; drop?: string[] };
export function hermesConfig(): HermesCfg {
  return ((loadConfig() as { hermes?: HermesCfg }).hermes ?? {}) as HermesCfg;
}

/**
 * Commande pour `hermes acp`. Par défaut « allégée » (scripts/hermes-acp-lite.py, python du venv de Hermes) :
 * 11 outils au lieu de 25, prompt fixe ~9 000 tokens au lieu de ~15 000 → bien plus rapide sur un modèle local.
 * config.json : "hermes": { "lite": false } pour tous les outils, "drop": [...] pour choisir.
 */
export function hermesLaunch(): { bin: string; args: string[]; env: Record<string, string> } {
  const cfg = hermesConfig();
  const py = IS_WIN ? path.join(hermesVenv(), "Scripts", "python.exe") : path.join(hermesVenv(), "bin", "python");
  const script = path.join(SERVER_ROOT, "scripts", "hermes-acp-lite.py");
  if (cfg.lite !== false && fs.existsSync(py) && fs.existsSync(script)) {
    return { bin: py, args: [script], env: cfg.drop ? { AGENT_HUB_HERMES_DROP: cfg.drop.join(",") } : {} };
  }
  return { bin: hermesBin(), args: ["acp", "--accept-hooks"], env: {} };
}

/** Lecture simple de ~/.hermes/config.yaml (bloc `model:`), sans dépendance YAML. */
export function hermesModelConfig(): { defaultModel?: string; provider?: string; baseUrl?: string } {
  try {
    const text = fs.readFileSync(path.join(os.homedir(), ".hermes", "config.yaml"), "utf8");
    const block = text.match(/^model:\n((?:[ \t]+.*\n?)+)/m)?.[1] ?? "";
    const get = (k: string) => block.match(new RegExp(`^[ \\t]+${k}:[ \\t]*['"]?([^'"\\n#]+?)['"]?[ \\t]*$`, "m"))?.[1]?.trim();
    return { defaultModel: get("default"), provider: get("provider"), baseUrl: get("base_url") };
  } catch {
    return {};
  }
}

export function lmStudioBase(): string {
  const url = process.env.LMSTUDIO_URL ?? hermesModelConfig().baseUrl ?? "http://127.0.0.1:1234/v1";
  return url.replace(/\/v1\/?$/, "").replace(/\/$/, "");
}

let versionCache: string | undefined;
async function hermesVersion(): Promise<string | undefined> {
  if (versionCache) return versionCache;
  try {
    const { stdout } = await run(hermesBin(), ["--version"], { timeout: 15000 });
    versionCache = stdout.match(/v(\d+\.\d+\.\d+)/)?.[1];
  } catch {
    /* inconnu */
  }
  return versionCache;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function lmStudioModels(): Promise<EngineModel[]> {
  const r = await fetch(`${lmStudioBase()}/api/v0/models`, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`LM Studio : HTTP ${r.status}`);
  const data = ((await r.json()) as any).data as any[];
  // v0.10 : niveaux de réflexion déclarés par LM Studio (API v1), par clé de modèle.
  const reasoning = new Map<string, { allowed_options?: string[]; default?: string }>();
  try {
    const r1 = await fetch(`${lmStudioBase()}/api/v1/models`, { signal: AbortSignal.timeout(3000) });
    if (r1.ok) {
      const j = (await r1.json()) as any;
      for (const m of (j.models ?? j.data ?? []) as any[]) {
        const rc = m?.capabilities?.reasoning;
        if (rc && Array.isArray(rc.allowed_options) && rc.allowed_options.length > 1) reasoning.set(String(m.key ?? m.id), rc);
      }
    }
  } catch {
    /* LM Studio ancien : pas de réglage */
  }
  return data
    .filter((m) => (m.type === "llm" || m.type === "vlm") && !/whisper|embed/i.test(m.id))
    .map((m) => ({
      id: String(m.id),
      name: String(m.id).split("/").pop()!,
      loaded: m.state === "loaded",
      vision: m.type === "vlm",
      contextLength: m.loaded_context_length ?? m.max_context_length ?? undefined,
      quantization: m.quantization ?? undefined,
      arch: m.arch ?? undefined,
      sizeBytes: typeof m.size_bytes === "number" ? m.size_bytes : undefined,
      ...(reasoning.has(String(m.id))
        ? { reasoningOptions: reasoning.get(String(m.id))!.allowed_options, defaultReasoning: reasoning.get(String(m.id))!.default }
        : {}),
    }))
    .sort((a, b) => Number(b.loaded) - Number(a.loaded) || a.id.localeCompare(b.id));
}

export function hermesDefaultMode(): PermissionMode {
  const m = hermesConfig().defaultPermissionMode as PermissionMode | undefined;
  return m && HERMES_MODES.includes(m) ? m : "default";
}

export async function hermesEngine(): Promise<Engine> {
  const base: Engine = {
    id: "hermes",
    name: "Hermes · LM Studio",
    available: false,
    runIn: ["sdk"],
    permissionModes: HERMES_MODES,
    defaultPermissionMode: hermesDefaultMode(),
  };
  if (!fs.existsSync(hermesBin())) return { ...base, reason: tr`Hermes Agent n'est pas installé sur le ${HOST}` };
  const version = await hermesVersion();
  const cfg = hermesModelConfig();
  let models: EngineModel[];
  try {
    models = await lmStudioModels();
  } catch {
    return { ...base, version, reason: tr`LM Studio n'est pas lancé sur le ${HOST} (serveur local sur le port 1234)` };
  }
  forgetUnloaded(models);
  for (const m of models) {
    const c = warmState(m.id);
    if (c) m.cache = c;
  }
  const defaultModel = cfg.defaultModel && models.some((m) => m.id === cfg.defaultModel) ? cfg.defaultModel : (models.find((m) => m.loaded) ?? models[0])?.id;
  return {
    ...base,
    available: models.length > 0,
    reason: models.length ? undefined : tr`Aucun modèle de chat dans LM Studio`,
    version,
    defaultModel,
    models,
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
let claudeModelsCache: { at: number; cli: string; models: EngineModel[] } | undefined;

/** Version de Claude Code utilisée (le lien ~/.local/bin/claude pointe sur …/versions/2.1.354) : la liste est relue quand elle change. */
function claudeCliVersion(): string {
  try {
    return env.claudePath ? fs.realpathSync(env.claudePath) : "sdk";
  } catch {
    return "?";
  }
}

async function claudeModels(): Promise<EngineModel[] | undefined> {
  const cli = claudeCliVersion();
  if (claudeModelsCache && claudeModelsCache.cli === cli && Date.now() - claudeModelsCache.at < 10 * 60_000) return claudeModelsCache.models;
  try {
    const { withClaudeProbe } = await import("../usage.js");
    const list: any[] = await withClaudeProbe((q) => q.supportedModels());
    const models: EngineModel[] = list.map((m) => ({
      id: String(m.value),
      name: String(m.displayName ?? m.value),
      description: m.description || undefined,
      resolvedModel: m.resolvedModel || undefined,
      loaded: true,
      vision: true,
      ...(m.supportsEffort && Array.isArray(m.supportedEffortLevels) ? { effortLevels: m.supportedEffortLevels } : {}),
      ...(m.supportsFastMode ? { fastMode: true } : {}),
    }));
    if (models.length) claudeModelsCache = { at: Date.now(), cli, models };
    return models.length ? models : claudeModelsCache?.models;
  } catch {
    return claudeModelsCache?.models; // la sonde a échoué : on garde la dernière liste connue
  }
}

/** Modèle par défaut de Claude Code (~/.claude/settings.json → model, ex. "opus" = toujours le dernier Opus). */
function claudeDefaultModel(): string | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8")).model;
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sans modèle choisi, une session prend celui des réglages Claude Code de l'utilisateur, pas le « Default (recommended) »
 * de la sonde (lancée sans réglages) : l'entrée "default" décrit donc ce qui sera vraiment utilisé.
 */
function withUserDefault(models: EngineModel[]): EngineModel[] {
  const pref = claudeDefaultModel();
  const target = pref && models.find((m) => m.id === pref || m.resolvedModel === pref);
  if (!target) return models;
  return models.map((m) =>
    m.id === "default"
      ? { ...m, name: tr`Par défaut · ${target.name}`, description: tr`Réglage de Claude Code sur le ${HOST} (${pref})`, resolvedModel: target.resolvedModel, effortLevels: target.effortLevels, fastMode: target.fastMode }
      : m,
  );
}

/** Effort par défaut de Claude Code (~/.claude/settings.json → effortLevel), sinon "high". */
function claudeDefaultEffort(): EffortLevel | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude", "settings.json"), "utf8")).effortLevel;
    return typeof v === "string" ? (v as EffortLevel) : undefined;
  } catch {
    return undefined;
  }
}

export async function listEngines(): Promise<Engine[]> {
  // v0.17 : seulement les IA choisies (config.json `engines`), dans l'ordre de préférence
  const { enabledEngines } = await import("../cli/enabled.js");
  const chosen = enabledEngines();
  const raw = chosen.includes("claude") ? await claudeModels() : undefined;
  const models = raw && withUserDefault(raw.map((m) => ({ ...m })));
  const defEffort = claudeDefaultEffort();
  if (models && defEffort) for (const m of models) if (m.effortLevels?.includes(defEffort)) m.defaultEffort = defEffort;
  const claude: Engine = {
    defaultModel: models?.length ? models[0].id : undefined,
    models,
    id: "claude",
    name: "Claude Code",
    available: true,
    runIn: monitorRunning() ? ["sdk", "terminal"] : ["sdk"],
    permissionModes: ["auto", "acceptEdits", "default", "plan", "bypassPermissions"],
    defaultPermissionMode: loadConfig().defaultPermissionMode,
  };
  const { geminiEngine } = await import("../gemini/engine.js");
  const { codexEngine } = await import("../codex/engine.js");
  return Promise.all(chosen.map((id) => (id === "claude" ? claude : id === "hermes" ? hermesEngine() : id === "gemini" ? geminiEngine() : codexEngine())));
}

/* ---------- préchauffage du cache de prompt de LM Studio ---------- */

const warming = new Map<string, Promise<number>>();
const warmedAt = new Map<string, number>();
const warmFailedAt = new Map<string, number>();
const warmConns = new Map<string, { kill: () => void }>();

/**
 * Envoie une conversation jetable à Hermes pour que LM Studio mette en cache le prompt fixe (système + outils) :
 * les sessions suivantes sur ce modèle démarrent ensuite en quelques secondes au lieu de 1 à 3 min.
 * Le cache de LM Studio dure tant que le modèle reste chargé.
 */
const warmKey = (model: string, reasoning?: string) => (reasoning ? `${model}|${reasoning}` : model);

export function warmupHermes(model: string, cwd: string, reasoning?: string): { started: boolean } {
  const key = warmKey(model, reasoning);
  if (warming.has(key)) return { started: false };
  const p = (async () => {
    const { AcpConnection } = await import("./acp.js");
    const { cleanEnv } = await import("./hermesSession.js");
    const launch = hermesLaunch();
    const t0 = Date.now();
    const conn = new AcpConnection(launch.bin, launch.args, { cwd, env: cleanEnv(launch.env) }, {
      onNotification: () => {},
      onRequest: async () => ({ outcome: { outcome: "cancelled" } }),
      onExit: () => {},
    });
    warmConns.set(key, conn);
    try {
      await conn.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agent-hub-warmup", version: "0.9" } });
      const s = await conn.request("session/new", { cwd, mcpServers: [] });
      const { ensureModelLoaded } = await import("../lmstudio.js");
      await ensureModelLoaded(model); // v0.13 : contexte maximal (sinon Hermes chargerait à 64 000)
      await conn.request("session/set_model", { sessionId: s.sessionId, modelId: `lmstudio:${model}` });
      // Le réglage de réflexion change le début du prompt (modèle de chat) : chaque réglage a son propre cache.
      if (reasoning) await conn.request("session/set_config_option", { sessionId: s.sessionId, configId: "reasoning_effort", value: reasoning });
      await conn.request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: tr`Réponds seulement : ok` }] });
      warmedAt.set(key, Date.now());
      return Date.now() - t0;
    } finally {
      warmConns.delete(key);
      conn.kill();
    }
  })();
  warming.set(key, p);
  p.catch((e) => {
    warmFailedAt.set(key, Date.now());
    console.warn(`[hermes] préchauffage ${model} : ${(e as Error).message}`);
  }).finally(() => warming.delete(key));
  return { started: true };
}

export function warmState(model: string, reasoning?: string): "warm" | "warming" | undefined {
  const key = warmKey(model, reasoning);
  if (warming.has(key)) return "warming";
  return warmedAt.has(key) ? "warm" : undefined;
}

/** Un modèle déchargé par LM Studio perd son cache. */
export function forgetUnloaded(models: EngineModel[]) {
  for (const m of models) {
    if (m.loaded) continue;
    for (const k of [...warmedAt.keys()]) if (k === m.id || k.startsWith(`${m.id}|`)) warmedAt.delete(k);
  }
}

export function markWarm(model: string, reasoning?: string) {
  warmedAt.set(warmKey(model, reasoning), Date.now());
}

/**
 * v0.10 — préchauffage automatique : toutes les minutes, si Hermes est disponible, préchauffe (un à la fois)
 * les modèles déjà chargés dans LM Studio qui ne le sont pas encore. Coupé par défaut (chaque modèle préchauffé occupe la mémoire) : config.json `hermes.autoWarm: true` pour l'activer.
 */
export function startHermesAutoWarm(log: { info: (m: string) => void }) {
  const tick = async () => {
    if ((hermesConfig() as { autoWarm?: boolean }).autoWarm !== true) return;
    if (warming.size > 0) return;
    // Pas pendant qu'une session Hermes travaille : LM Studio traite une requête à la fois.
    const { allSessions } = await import("../store.js");
    if (allSessions().some((x) => x.engine === "hermes" && (x.status === "running" || x.status === "waiting_permission"))) return;
    let eng: Engine;
    try {
      eng = await hermesEngine();
    } catch {
      return;
    }
    if (!eng.available) return;
    const next = eng.models?.find((m) => m.loaded && !m.cache && Date.now() - (warmFailedAt.get(warmKey(m.id)) ?? 0) > 30 * 60_000);
    if (!next) return;
    log.info(tr`[hermes] préchauffage automatique de ${next.id}`);
    const t0 = Date.now();
    warmupHermes(next.id, os.homedir());
    warming.get(next.id)?.then(() => log.info(tr`[hermes] ${next.id} prêt (${Math.round((Date.now() - t0) / 1000)} s)`)).catch(() => {});
  };
  setTimeout(() => void tick(), 15_000).unref();
  setInterval(() => void tick(), 60_000).unref();
}

/** v0.11 — arrête les préchauffages en cours d'un modèle (avant de l'éjecter). */
export function cancelWarmup(model: string) {
  for (const [k, c] of warmConns) {
    if (k === model || k.startsWith(`${model}|`)) {
      c.kill();
      warmFailedAt.set(k, Date.now()); // pas de nouvel essai automatique tout de suite
    }
  }
}

/** v0.11 — un préchauffage est-il en cours sur ce modèle (tous réglages de réflexion) ? */
export function isWarming(model: string): boolean {
  for (const k of warming.keys()) if (k === model || k.startsWith(`${model}|`)) return true;
  return false;
}
