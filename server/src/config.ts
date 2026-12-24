import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBin } from "./platform.js";
import { ENGINE_IDS, type EngineId, type PermissionMode } from "./types.js";

/** Racine de server/ (fonctionne depuis src/ avec tsx comme depuis dist/). */
export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const envFile = path.join(SERVER_ROOT, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (/^~[\\/]/.test(p)) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolvePath(p: string): string {
  return path.resolve(SERVER_ROOT, expandHome(p));
}

const token = process.env.AGENT_HUB_TOKEN ?? "";
if (token.length < 16) {
  console.error(
    "[agent-hub] AGENT_HUB_TOKEN manquant ou trop court (16 caractères min.). " +
      "Lance `npm run setup` à la racine du projet (ou copie .env.example en .env et génère un token avec `npm run token`).",
  );
  process.exit(1);
}

/** Programmes de la dictée : .env, sinon tools/ (installé par `npm run voice` sous Windows), sinon PATH et dossiers habituels. */
const TOOLS_DIR = path.join(SERVER_ROOT, "tools", "whisper");
const tool = (fromEnv: string | undefined, name: string) => (fromEnv ? resolvePath(fromEnv) : (findBin(name, [TOOLS_DIR]) ?? name));

/** Le premier modèle whisper présent dans models/ (le plus précis d'abord), sinon le nom attendu par défaut. */
function whisperModel(): string {
  if (process.env.WHISPER_MODEL) return resolvePath(process.env.WHISPER_MODEL);
  const dir = path.join(SERVER_ROOT, "models");
  const names = ["large-v3-turbo", "large-v3-turbo-q5_0", "medium", "small", "base"].map((n) => path.join(dir, `ggml-${n}.bin`));
  return names.find((f) => fs.existsSync(f)) ?? names[0];
}

export const env = {
  token,
  /** Compte Tailscale autorisé à lire GET /api/widget sans token (§7 nonies). Vide = désactivé. */
  widgetLogin: (process.env.WIDGET_TAILSCALE_LOGIN ?? "").trim().toLowerCase(),
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? "0.0.0.0",
  configPath: resolvePath(process.env.CONFIG_PATH ?? "./config.json"),
  dataDir: resolvePath(process.env.DATA_DIR ?? "./data"),
  whisperBin: tool(process.env.WHISPER_BIN, "whisper-cli"),
  whisperServerBin: tool(process.env.WHISPER_SERVER_BIN, "whisper-server"),
  whisperModel: whisperModel(),
  whisperThreads: Number(process.env.WHISPER_THREADS ?? Math.max(4, os.cpus().length - 2)),
  ffmpegBin: tool(process.env.FFMPEG_BIN, "ffmpeg"),
  // Claude Code installé sur la machine (mis à jour par son installeur) plutôt que la copie figée embarquée par le SDK :
  // sinon les nouveaux modèles n'apparaissent pas et les alias (« opus ») pointent sur l'ancien.
  // Seul l'installeur officiel pose un vrai exécutable ici ; un `claude.cmd` de npm ne se lance pas directement.
  claudePath: process.env.CLAUDE_PATH ? resolvePath(process.env.CLAUDE_PATH) : findBin("claude", [path.join(os.homedir(), ".local", "bin")]),
  /** Empêcher la mise en veille tant que le serveur tourne (sinon la machine devient injoignable). KEEP_AWAKE=0 pour couper. */
  keepAwake: process.env.KEEP_AWAKE !== "0",
};

export type ProjectConfig = { path: string; name?: string };
export type HubConfig = {
  projects: ProjectConfig[];
  /** Dossiers dont chaque sous-dossier contenant un .git devient un projet. */
  projectRoots: string[];
  defaultPermissionMode: PermissionMode;
  /**
   * Outils pour lesquels le hub est TOUJOURS consulté, même si une règle "allow" de
   * ~/.claude/settings.json les autorise. Noms exacts ("Write", "Bash"…) ou "*" pour tous.
   */
  alwaysAsk: string[];
  /** Préfixes de noms de process ignorés dans /api/system → ports. */
  ignoreProcesses: string[];
  /** Suivi des sessions Claude Code lancées à la main dans tmux. */
  tmuxEnabled: boolean;
  /** Durée max (s) pendant laquelle une permission tmux attend le hub avant de rendre la main au terminal. */
  tmuxPermissionWaitSec: number;
  /** Termes ajoutés au prompt de vocabulaire de whisper (noms propres, libs, jargon). */
  transcribeVocabulary: string[];
  /**
   * IA proposées, dans l'ordre de préférence (la première est celle du bouton de lancement rapide).
   * Absent : Claude et Hermes, plus Gemini et Codex s'ils sont installés.
   */
  engines?: EngineId[];
  /** Réglages Hermes (lite, drop, autoWarm…), lus par hermes/engines.ts. */
  hermes?: Record<string, unknown>;
};

/** Relu à chaque appel : on peut éditer config.json sans redémarrer. */
export function loadConfig(): HubConfig {
  let raw: Partial<HubConfig> = {};
  if (fs.existsSync(env.configPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(env.configPath, "utf8"));
    } catch (e) {
      console.error(`[agent-hub] config.json invalide : ${(e as Error).message}`);
    }
  }
  return {
    projects: (raw.projects ?? []).map((p) => ({ ...p, path: resolvePath(p.path) })),
    projectRoots: (raw.projectRoots ?? []).map(resolvePath),
    defaultPermissionMode: raw.defaultPermissionMode ?? "auto",
    alwaysAsk: Array.isArray(raw.alwaysAsk) ? raw.alwaysAsk.filter((x) => typeof x === "string") : [],
    ignoreProcesses: Array.isArray(raw.ignoreProcesses) ? raw.ignoreProcesses.filter((x) => typeof x === "string") : [],
    tmuxEnabled: raw.tmuxEnabled ?? true,
    tmuxPermissionWaitSec: Math.min(600, Math.max(0, Number(raw.tmuxPermissionWaitSec ?? 120))),
    transcribeVocabulary: Array.isArray(raw.transcribeVocabulary) ? raw.transcribeVocabulary.filter((x) => typeof x === "string") : [],
    ...(Array.isArray(raw.engines) && raw.engines.some((e) => ENGINE_IDS.includes(e)) ? { engines: [...new Set(raw.engines.filter((e) => ENGINE_IDS.includes(e)))] } : {}),
    ...(raw.hermes && typeof raw.hermes === "object" ? { hermes: raw.hermes } : {}),
  };
}
