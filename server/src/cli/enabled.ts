import { loadConfig } from "../config.js";
import { codexBin } from "../codex/engine.js";
import { agyBin } from "../gemini/engine.js";
import type { EngineId } from "../types.js";

/** IA proposées par ce serveur, la préférée d'abord. Sans réglage : Claude, Hermes, et les autres si elles sont installées. */
export function enabledEngines(): EngineId[] {
  const chosen = loadConfig().engines;
  if (chosen) return chosen;
  return ["claude", ...(agyBin() ? (["gemini"] as const) : []), ...(codexBin() ? (["codex"] as const) : []), "hermes"];
}
