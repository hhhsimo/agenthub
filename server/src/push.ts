import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import webpush from "web-push";
import type { WebSocket } from "ws";
import { onEvent } from "./bus.js";
import { getMessages, getSession } from "./store.js";
import { HOST, HUB_HOME, IS_MAC, IS_WIN } from "./platform.js";
import { ApiError, type Session } from "./types.js";
import { screenHelper } from "./win32/helper.js";
import { currentLang, tr, type Lang } from "./i18n.js";

/**
 * §7 quater (v0.8) — notifications Web Push quand une conversation attend l'utilisateur.
 * Clés VAPID et abonnements dans ~/.agent-hub (jamais dans le dépôt, jamais journalisés).
 */

const dir = HUB_HOME;
const vapidFile = path.join(dir, "vapid.json");
const subsFile = path.join(dir, "push-subscriptions.json");

/** Contact demandé par les services de notification (adresse du projet, aucune donnée de l'utilisateur). */
const VAPID_SUBJECT = "https://github.com/hhhsimo/agenthub";

type Sub = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceId: string;
  label?: string;
  createdAt: string;
};

export type PushKind = "permission" | "question" | "input" | "test";

let vapid: { publicKey: string; privateKey: string; subject: string } | undefined;
let subs: Sub[] = [];

function writePrivate(file: string, data: unknown) {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function init() {
  if (vapid) return;
  try {
    vapid = JSON.parse(fs.readFileSync(vapidFile, "utf8"));
  } catch {
    const k = webpush.generateVAPIDKeys();
    vapid = { publicKey: k.publicKey, privateKey: k.privateKey, subject: VAPID_SUBJECT };
    writePrivate(vapidFile, vapid);
  }
  webpush.setVapidDetails(vapid!.subject, vapid!.publicKey, vapid!.privateKey);
  try {
    subs = JSON.parse(fs.readFileSync(subsFile, "utf8"));
    if (!Array.isArray(subs)) subs = [];
  } catch {
    subs = [];
  }
}

const saveSubs = () => writePrivate(subsFile, subs);

export function vapidPublicKey(): string {
  init();
  return vapid!.publicKey;
}

export function addSubscription(body: unknown) {
  init();
  const b = (body ?? {}) as { subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }; deviceId?: unknown; label?: unknown };
  const sub = b.subscription;
  if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint)) {
    throw new ApiError(400, "bad_request", tr`subscription.endpoint (https) manquant`);
  }
  if (typeof sub.keys?.p256dh !== "string" || typeof sub.keys?.auth !== "string") {
    throw new ApiError(400, "bad_request", tr`subscription.keys.p256dh et keys.auth requis`);
  }
  if (typeof b.deviceId !== "string" || !b.deviceId.trim()) throw new ApiError(400, "bad_request", tr`deviceId requis`);
  const deviceId = b.deviceId.trim();
  subs = subs.filter((s) => s.endpoint !== sub.endpoint && s.deviceId !== deviceId);
  subs.push({
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    deviceId,
    label: typeof b.label === "string" ? b.label.slice(0, 40) : undefined,
    createdAt: new Date().toISOString(),
  });
  saveSubs();
}

export function removeSubscription(endpoint: unknown) {
  init();
  if (typeof endpoint !== "string") throw new ApiError(400, "bad_request", tr`endpoint requis`);
  const before = subs.length;
  subs = subs.filter((s) => s.endpoint !== endpoint);
  if (subs.length !== before) saveSubs();
}

/* ---------- présence (pas de notification quand l'app est au premier plan) ---------- */

const presence = new Map<WebSocket, { deviceId: string; visible: boolean }>();

export function setPresence(ws: WebSocket, m: { deviceId?: unknown; visible?: unknown }) {
  if (typeof m.deviceId !== "string" || !m.deviceId) return;
  if (!presence.has(ws)) ws.on("close", () => presence.delete(ws));
  presence.set(ws, { deviceId: m.deviceId, visible: m.visible === true });
}

function deviceVisible(deviceId: string): boolean {
  for (const [ws, p] of presence) {
    if (p.deviceId === deviceId && p.visible && ws.readyState === ws.OPEN) return true;
  }
  return false;
}

/* ---------- envoi ---------- */

type Payload = { v: 1; lang: Lang; kind: PushKind; sessionId: string; title: string; body: string; url: string; ts: string };

async function sendOne(sub: Sub, payload: Payload): Promise<void> {
  try {
    await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), {
      TTL: 3600,
      urgency: "high",
      topic: payload.sessionId ? payload.sessionId.replace(/-/g, "").slice(0, 32) : undefined,
    });
  } catch (e) {
    const status = (e as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      subs = subs.filter((s) => s.endpoint !== sub.endpoint);
      saveSubs();
    }
    const body = (e as { body?: string }).body;
    throw new Error(`service push : ${status ?? ""} ${String(body ?? (e as Error).message).slice(0, 200)}`.trim());
  }
}

export async function sendTest(endpoint: unknown) {
  init();
  const sub = subs.find((s) => s.endpoint === endpoint);
  if (!sub) throw new ApiError(404, "not_found", tr`Abonnement inconnu`);
  try {
    await sendOne(sub, { v: 1, lang: currentLang(), kind: "test", sessionId: "", title: "agenthub", body: tr`Les notifications marchent ✔`, url: "/", ts: new Date().toISOString() });
  } catch (e) {
    throw new ApiError(502, "internal", (e as Error).message);
  }
}

function notify(session: Session, kind: PushKind, body: string) {
  init();
  if (!subs.length) return;
  const payload: Payload = {
    v: 1,
    lang: currentLang(),
    kind,
    sessionId: session.id,
    title: session.title || "agenthub",
    body: body.replace(/\s+/g, " ").trim().slice(0, 180) || tr`Attend ta réponse`,
    url: `/#/s/${session.id}`,
    ts: new Date().toISOString(),
  };
  for (const sub of [...subs]) {
    if (deviceVisible(sub.deviceId)) continue;
    sendOne(sub, payload).catch((e) => console.warn(`[push] ${sub.label ?? sub.deviceId} : ${(e as Error).message}`));
  }
}

/**
 * v0.10 — secondes depuis le dernier vrai événement clavier/souris sur la machine (CGEventSource, GetLastInputInfo).
 * Pas HIDIdleTime : RustDesk le remet à zéro en continu pour garder le Mac éveillé.
 * En cas d'échec : Infinity (on notifie).
 */
function idleSeconds(): Promise<number> {
  if (IS_WIN) return screenHelper.call<number>("idle", {}, 5000).then((ms) => ms / 1000, () => Infinity);
  if (!IS_MAC) return Promise.resolve(Infinity);
  return new Promise((resolve) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", 'ObjC.import("CoreGraphics"); $.CGEventSourceSecondsSinceLastEventType(1, 0xFFFFFFFF)'],
      { timeout: 3000 },
      (err, out) => {
        const sec = Number(String(out ?? "").trim());
        resolve(err || !Number.isFinite(sec) ? Infinity : sec);
      },
    );
  });
}

function lastAssistantText(sessionId: string): string {
  const { messages } = getMessages(sessionId, 0, 100000);
  for (let i = messages.length - 1; i >= 0 && i >= messages.length - 60; i--) {
    const m = messages[i];
    if (m.role === "user") break;
    if (m.role === "assistant" && m.kind === "text" && m.text?.trim() && !m.parentToolUseId) return m.text.trim().slice(0, 120);
  }
  return tr`Tour terminé`;
}

export function startPush() {
  init();
  onEvent((type, data) => {
    if (type === "permission.request") {
      const req = (data as { request: import("./types.js").PendingRequest }).request;
      const s = getSession(req.sessionId);
      if (!s) return;
      if (req.kind === "question") notify(s, "question", req.questions?.[0]?.question ?? req.title);
      else notify(s, "permission", req.title);
    } else if (type === "session.status") {
      const d = data as { sessionId: string; status: string; previous: string };
      const s = getSession(d.sessionId);
      if (!s) return;
      if (s.source === "terminal") {
        if (d.status === "waiting_permission") notify(s, "permission", tr`Attend une validation dans un terminal du ${HOST}`);
        return;
      }
      if (d.previous === "running" && d.status === "waiting_input" && !s.pendingRequests.some((r) => r.kind === "question")) {
        // Laisse au dernier message le temps d'arriver (tmux : transcript lu juste après le hook Stop).
        setTimeout(async () => {
          if (s.status !== "waiting_input") return;
          // Session dans un terminal et utilisateur devant la machine : il voit déjà la fin du tour.
          if (s.source === "tmux" && (await idleSeconds()) < 120) return;
          notify(s, "input", lastAssistantText(s.id));
        }, 400);
      }
    }
  });
}
