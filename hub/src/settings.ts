import { tr } from "./lib/i18n";
// Réglages locaux (localStorage du navigateur, jamais commités).

export type Settings = {
  baseUrl: string; // ex. "http://100.64.0.2:8787"
  token: string;
  remoteDesktopUrl: string; // lien ou protocole du client de bureau à distance
  quickReplies: string[];
  sound: boolean;
  pinnedProjects: string[]; // ids des projets épinglés en haut de la page Projets
};

const KEY = "agent-hub.settings.v1";

export const DEFAULT_SETTINGS: Settings = {
  baseUrl: "",
  token: "",
  remoteDesktopUrl: "",
  quickReplies: [tr`Oui`, "Continue", tr`Lance les tests`, "Commit"],
  sound: true,
  pinnedProjects: [],
};

export const MOCK_SETTINGS = { baseUrl: (import.meta.env.VITE_MOCK_URL as string | undefined) || "http://localhost:8788", token: "dev" };

/**
 * Le hub est servi par le serveur lui-même (cas normal) : l'adresse est celle de la page.
 * Vide en développement (vite : 5173, 4173), où il faut saisir l'adresse du serveur.
 */
export function servedByMacOrigin(): string {
  if (typeof location === "undefined" || import.meta.env.DEV || !/^https?:$/.test(location.protocol)) return "";
  if (/^(4173|4174|5173)$/.test(location.port)) return "";
  return location.origin;
}

/**
 * Lien de connexion affiché par l'installeur (et son QR code) : http://<machine>:8787/#/connect?token=…
 * Le token est après le « # » : il n'est jamais envoyé sur le réseau, et il est retiré de l'adresse aussitôt lu.
 */
export function readConnectLink(): void {
  const m = location.hash.match(/^#\/connect\?(.*)$/);
  if (!m) return;
  const token = new URLSearchParams(m[1]).get("token")?.trim();
  history.replaceState(null, "", location.pathname + location.search + "#/");
  if (token) saveSettings({ ...loadSettings(), token, ...(servedByMacOrigin() ? { baseUrl: servedByMacOrigin() } : {}) });
}

export function loadSettings(): Settings {
  const sameOrigin = servedByMacOrigin();
  try {
    const raw = localStorage.getItem(KEY);
    // en dev (npm run dev), sans réglages : branché directement sur le mock
    if (!raw) return { ...DEFAULT_SETTINGS, ...(import.meta.env.DEV ? MOCK_SETTINGS : {}), ...(sameOrigin ? { baseUrl: sameOrigin } : {}) };
    const s = { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<Settings>) };
    if (!s.baseUrl && sameOrigin) s.baseUrl = sameOrigin;
    return s;
  } catch {
    return { ...DEFAULT_SETTINGS, ...(sameOrigin ? { baseUrl: sameOrigin } : {}) };
  }
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // stockage indisponible (navigation privée) : les réglages restent en mémoire
  }
}

export function normalizeBaseUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  if (u && !/^https?:\/\//i.test(u)) u = "http://" + u;
  // http sans port : le serveur du Mac écoute sur 8787 ; https (tailscale serve) : port 443 par défaut, on n'ajoute rien
  if (u && /^http:\/\//i.test(u) && !/:\d+$/.test(u.replace(/^http:\/\//i, ""))) u += ":8787";
  return u;
}

export function isConfigured(s: Settings): boolean {
  return !!s.baseUrl && !!s.token;
}
