import { store } from "../store";
import { tr } from "./i18n";

/** La machine qui fait tourner le serveur : son nom dans les phrases, et ce qui change selon le système (contrat v0.15). */

const KEY = "agent-hub.platform";

/** Retenu d'une connexion à l'autre, pour les textes affichés avant d'être connecté. */
export function rememberPlatform(p: string | undefined) {
  try {
    if (p) localStorage.setItem(KEY, p);
  } catch {
    // stockage indisponible
  }
}

function platform(): string | undefined {
  const p = store.get().server?.platform;
  if (p) return p;
  try {
    return localStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** « Mac », « PC » ou, tant qu'on ne sait pas, « serveur » : tous masculins, donc « le / du / au » conviennent. */
export function hostName(): string {
  const p = platform();
  return p === "darwin" ? "Mac" : p ? "PC" : tr`serveur`;
}

/** Même nom en début de phrase ou seul. */
export function hostTitle(): string {
  const n = hostName();
  return n.charAt(0).toUpperCase() + n.slice(1);
}

export const isWindowsHost = () => platform() === "win32";
export const fileManagerName = () => (isWindowsHost() ? tr`Explorateur` : platform() === "linux" ? tr`Fichiers` : "Finder");

/** Chemin raccourci : /Users/moi/x, /home/moi/x et C:\Users\moi\x → ~/x (séparateur d'origine gardé). */
export function shortPath(p: string): string {
  return p.replace(/^(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\\/]+(?=[\\/]|$)/, "~");
}

/** Dernier élément d'un chemin macOS ou Windows. */
export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? "";
