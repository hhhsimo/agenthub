import { useSyncExternalStore } from "react";

// Routage par hash : #/s/<id>, #/new, #/settings. Le bouton retour de la tablette fonctionne.
export type Route =
  | { name: "home" }
  | { name: "session"; id: string }
  | { name: "new"; projectId?: string }
  | { name: "mac" }
  | { name: "settings" };

function parse(hash: string): Route {
  const h = hash.replace(/^#/, "");
  const m = h.match(/^\/s\/([^/]+)$/);
  if (m) return { name: "session", id: decodeURIComponent(m[1]) };
  const p = h.match(/^\/new(?:\/([^/]+))?$/);
  if (p) return { name: "new", projectId: p[1] ? decodeURIComponent(p[1]) : undefined };
  if (h === "/mac") return { name: "mac" };
  if (h === "/settings") return { name: "settings" };
  return { name: "home" };
}

let current = parse(location.hash);
const listeners = new Set<() => void>();
window.addEventListener("hashchange", () => {
  current = parse(location.hash);
  for (const l of listeners) l();
});

/** Conversation ouverte en ce moment (hors React), et abonnement aux changements de route. */
export function currentSessionId(): string | undefined {
  return current.name === "session" ? current.id : undefined;
}
export function onRouteChange(l: () => void) {
  listeners.add(l);
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

export function navigate(path: string, replace = false) {
  const target = "#" + path;
  if (location.hash === target) return;
  if (replace) history.replaceState(null, "", target);
  else location.hash = path;
  if (replace) {
    current = parse(target);
    for (const l of listeners) l();
  }
}

/** Dernière session ouverte, pour y revenir après Réglages / Nouvel agent. */
let lastSession: string | undefined;
export function rememberSession(id: string | undefined) {
  lastSession = id;
}
export function backToChat() {
  navigate(lastSession ? `/s/${lastSession}` : "/");
}
