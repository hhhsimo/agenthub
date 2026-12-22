// Mise à jour de l'app installée (PWA Edge) : sans ça, Edge ne regarde qu'à l'ouverture (ou toutes les 24 h)
// et la nouvelle version n'apparaît qu'après une ou deux relances. Ici : vérification chaque minute et au retour
// sur l'app ; dès qu'une version est prête, le service worker prend la main et la page se recharge toute seule.
import { registerSW } from "virtual:pwa-register";
import { locale, tr } from "./i18n";

declare const __BUILD_TIME__: string;
export const BUILD_TIME: string = typeof __BUILD_TIME__ === "string" ? __BUILD_TIME__ : "";

export function startAutoUpdate() {
  if (import.meta.env.DEV || !("serviceWorker" in navigator)) return;
  registerSW({
    immediate: true,
    onRegisteredSW(_url, reg) {
      if (!reg) return;
      const check = () => {
        if (navigator.onLine) void reg.update().catch(() => {});
      };
      setInterval(check, 60_000);
      document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && check());
      window.addEventListener("focus", check);
    },
  });
}

export function buildLabel(): string {
  if (!BUILD_TIME) return tr`développement`;
  return new Date(BUILD_TIME).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
}
