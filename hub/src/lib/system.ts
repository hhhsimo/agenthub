import { store, toast } from "../store";
import { screenApi, ApiError } from "../api/client";
import type { OpenRequest } from "../api/types";
import { hostName } from "./host";
import { tr } from "./i18n";

/** Lien de bureau à distance : celui des Réglages, sinon RustDesk vers l'IP du Mac (CONTRACT §7 bis). */
export function remoteDesktopUrl(): string {
  const { remoteDesktopUrl, baseUrl } = store.get().settings;
  if (remoteDesktopUrl.trim()) return remoteDesktopUrl.trim();
  try {
    return baseUrl ? `rustdesk://${new URL(baseUrl).hostname}` : "";
  } catch {
    return "";
  }
}

/** Lance le client de bureau à distance. */
export function openMac() {
  const url = remoteDesktopUrl();
  if (!url) {
    toast(tr`Configure l'adresse du ${hostName()} dans Réglages`);
    return;
  }
  window.location.href = url;
}

export function toggleFullscreen() {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen?.().catch(() => toast(tr`Plein écran refusé par le navigateur`));
}

/** POST /api/open : ouvrir une URL, une appli ou un dossier SUR le Mac. */
export async function openOnMac(body: OpenRequest, okText = tr`Ouvert sur le ${hostName()}`): Promise<boolean> {
  const { baseUrl, token } = store.get().settings;
  try {
    await screenApi.open({ baseUrl, token }, body);
    toast(okText);
    return true;
  } catch (e) {
    toast(tr`Ouverture impossible : ${e instanceof ApiError ? e.message : String(e)}`, "error");
    return false;
  }
}
