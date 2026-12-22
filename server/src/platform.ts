import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Tout ce qui dépend du système d'exploitation passe par ici (macOS et Windows ; ailleurs : fonctions de base). */

export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";

/** Nom de la machine dans les messages : « sur le Mac », « sur le PC » (les deux sont masculins). */
export const HOST = IS_MAC ? "Mac" : "PC";

/** Données de l'utilisateur hors du dépôt : clés de notification, images jointes, vignettes. */
export const HUB_HOME = process.env.AGENT_HUB_HOME ? path.resolve(process.env.AGENT_HUB_HOME) : path.join(os.homedir(), ".agent-hub");

const EXE = IS_WIN ? ".exe" : "";

/** Dossiers où chercher un programme, en plus du PATH (un service démarre souvent avec un PATH minimal). */
function extraDirs(): string[] {
  const home = os.homedir();
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    return [
      path.join(home, ".local", "bin"),
      path.join(local, "Microsoft", "WinGet", "Links"),
      path.join(process.env.ProgramFiles ?? "C:\\Program Files", "ffmpeg", "bin"),
      path.join(home, "scoop", "shims"),
      "C:\\ProgramData\\chocolatey\\bin",
    ];
  }
  return [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Chemin d'un programme (sans extension) : `first` (dossiers prioritaires), PATH, puis dossiers habituels. */
export function findBin(name: string, first: string[] = []): string | undefined {
  const dirs = [...first, ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter), ...extraDirs()].filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, name + EXE);
    if (isFile(p)) return p;
  }
  return undefined;
}

/**
 * Chemin cité dans un texte ou reçu du hub → chemin absolu.
 * Accepte `file://…`, `~/…`, `/…`, et sous Windows `C:\…`, `C:/…`, `~\…`.
 */
export function resolveUserPath(raw: string, cwd?: string): string {
  let p = raw.trim();
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\//i, "");
    if (IS_WIN) p = p.replace(/^\/(?=[A-Za-z]:)/, ""); // file:///C:/x → C:/x
  }
  try {
    p = decodeURI(p);
  } catch {
    /* pas une URL encodée : garder tel quel */
  }
  if (p === "~") return os.homedir();
  if (/^~[\\/]/.test(p)) return path.join(os.homedir(), p.slice(2));
  if (path.isAbsolute(p)) return path.normalize(p);
  return cwd ? path.resolve(cwd, p) : p;
}

/** Chemin réseau Windows (`\\\\serveur\\partage`) : l'ouvrir enverrait les identifiants de session à ce serveur. */
export function isNetworkPath(p: string): boolean {
  return IS_WIN && /^[\\/]{2}/.test(p);
}

/** Dernier élément d'un chemin, qu'il vienne de Windows ou de macOS. */
export function baseName(p: unknown): string {
  return String(p ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";
}

/** `child` est-il `parent` ou dedans ? (insensible à la casse sous Windows, comme `path.relative`) */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
