import { contractAtLeast, type Session } from "../api/types";
import { baseName } from "./host";
import { tr } from "./i18n";

const HOUR = 3600000;
/** Une session sans activité depuis ce délai, qui ne travaille pas et n'attend pas de validation, passe « au repos ». */
export const REST_AFTER_MS = 12 * HOUR;

/**
 * Titre lisible. Le serveur nomme les sessions terminal sans nom « (terminal) moi » / « (tmux) dossier » :
 * on retire le préfixe, et si ce qui reste n'est que le nom du dossier, on affiche « Claude · <projet> ».
 */
export function displayTitle(s: Pick<Session, "title" | "projectPath">, projectName?: string): string {
  const raw = (s.title || "").trim();
  const m = raw.match(/^\((terminal|tmux)\)\s*(.*)$/i);
  if (!m) return raw || tr`Sans titre`;
  const rest = m[2].trim();
  const folder = baseName(s.projectPath);
  if (!rest || rest === folder) return `Claude · ${projectName || folder || "terminal"}`;
  return rest;
}

/** Au repos : rien ne se passe depuis longtemps et rien ne t'attend vraiment. */
export function isResting(s: Session, now = Date.now()): boolean {
  if (s.status === "done" || s.status === "running" || s.status === "waiting_permission") return false;
  if (s.pendingRequests.length > 0) return false;
  return now - Date.parse(s.updatedAt) > REST_AFTER_MS;
}

/** Le hub peut-il fermer cette session ? (le Mac refuse les autres : 501) */
export function canCloseSession(s: Session, contractVersion: string | undefined): boolean {
  if (s.status === "done") return false;
  if (s.source === "sdk") return true;
  if (s.source === "tmux") return contractAtLeast(contractVersion, 7) || (contractAtLeast(contractVersion, 5) && !!s.tmux?.launchedByHub);
  return false; // "terminal" (hors tmux) : lecture seule
}
