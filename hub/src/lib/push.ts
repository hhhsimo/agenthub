// Notifications Web Push (contrat v0.8) : le Mac prévient cet appareil quand une conversation attend l'utilisateur,
// même app fermée. Réception et toucher : public/push-sw.js (dans le service worker).
import { api, type Conn } from "../api/client";
import { navigate } from "../router";
import { tr } from "./i18n";

const DEVICE_KEY = "agent-hub.deviceId";

/** Identifiant stable de cet appareil (pour que le Mac sache s'il est déjà au premier plan, cf. presence). */
export function deviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return "anonyme";
  }
}

export function deviceLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "PC";
  return tr`Navigateur`;
}

const isIos = () => /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const isStandalone = () =>
  matchMedia("(display-mode: standalone)").matches ||
  matchMedia("(display-mode: fullscreen)").matches ||
  (navigator as unknown as { standalone?: boolean }).standalone === true;

export type PushSupport = "ok" | "ios-not-installed" | "unsupported" | "dev";

export function pushSupport(): PushSupport {
  if (import.meta.env.DEV) return "dev"; // pas de service worker en dev (vite preview / build seulement)
  // iOS : Web Push seulement dans l'app ajoutée à l'écran d'accueil (iOS 16.4+)
  if (isIos() && !isStandalone()) return "ios-not-installed";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  return "ok";
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function registration(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.ready;
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== "ok") return null;
  try {
    return await (await registration()).pushManager.getSubscription();
  } catch {
    return null;
  }
}

/** Demande l'autorisation, s'abonne auprès du service push du navigateur et enregistre l'abonnement sur le Mac. */
export async function enablePush(conn: Conn): Promise<void> {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error(perm === "denied" ? tr`Notifications refusées dans les réglages de l'appareil` : tr`Autorisation non donnée`);
  const { publicKey } = await api.pushVapid(conn);
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  // clé du Mac changée (ex. VAPID régénéré) : se réabonner
  const key = sub?.options.applicationServerKey;
  if (sub && key && !sameKey(new Uint8Array(key), b64urlToBytes(publicKey))) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
  await api.pushSubscribe(conn, { subscription: sub.toJSON(), deviceId: deviceId(), label: deviceLabel() });
}

function sameKey(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export async function disablePush(conn: Conn): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  try {
    await api.pushUnsubscribe(conn, sub.endpoint);
  } finally {
    await sub.unsubscribe();
  }
}

export async function testPush(conn: Conn): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) throw new Error(tr`Pas abonné sur cet appareil`);
  await api.pushTest(conn, sub.endpoint);
}

/** À la connexion : si cet appareil est abonné, renvoyer l'abonnement au Mac (il a pu l'oublier ou l'endpoint a changé). */
export async function resyncPush(conn: Conn): Promise<void> {
  const sub = await currentSubscription();
  if (!sub || Notification.permission !== "granted") return;
  try {
    await api.pushSubscribe(conn, { subscription: sub.toJSON(), deviceId: deviceId(), label: deviceLabel() });
  } catch {
    // le Mac ne connaît pas encore le push (< v0.8) ou est injoignable : réessai à la prochaine connexion
  }
}

/** Cet appareil reçoit déjà les push : pas de notification locale en double (src/lib/alert.ts). */
let pushActive = false;
export const isPushActive = () => pushActive;
export async function refreshPushActive(): Promise<boolean> {
  pushActive = !!(await currentSubscription()) && Notification.permission === "granted";
  return pushActive;
}

/** Toucher une notification alors que l'app est déjà ouverte : le service worker demande d'aller sur la conversation. */
export function listenNotificationClicks() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (e) => {
    const d = e.data as { type?: string; sessionId?: string } | null;
    if (d?.type === "open-session" && d.sessionId) navigate(`/s/${encodeURIComponent(d.sessionId)}`);
  });
}
