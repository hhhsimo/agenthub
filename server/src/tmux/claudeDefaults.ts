import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Dans Claude Code interactif, `/model` et `/effort` enregistrent aussi le choix comme défaut
 * (~/.claude/settings.json : model, effortLevel, modelSettings). Le hub veut changer UNE session :
 * on remet ces clés comme avant, sans toucher au reste du fichier.
 */

const FILE = path.join(os.homedir(), ".claude", "settings.json");
const KEYS = ["model", "effortLevel", "modelSettings"] as const;

/* eslint-disable @typescript-eslint/no-explicit-any */
function read(): any | undefined {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return undefined;
  }
}

export function snapshotClaudeDefaults(): Record<string, string | undefined> | undefined {
  const data = read();
  if (!data) return undefined;
  return Object.fromEntries(KEYS.map((k) => [k, data[k] === undefined ? undefined : JSON.stringify(data[k])]));
}

export function restoreClaudeDefaults(snap: Record<string, string | undefined> | undefined) {
  if (!snap) return;
  const data = read();
  if (!data) return;
  let changed = false;
  for (const k of KEYS) {
    const now = data[k] === undefined ? undefined : JSON.stringify(data[k]);
    if (now === snap[k]) continue;
    changed = true;
    if (snap[k] === undefined) delete data[k];
    else data[k] = JSON.parse(snap[k]!);
  }
  if (!changed) return;
  const tmp = `${FILE}.agent-hub.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  fs.renameSync(tmp, FILE);
}
