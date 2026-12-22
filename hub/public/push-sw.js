// Notifications Web Push (contrat v0.8) — importé dans le service worker généré par Workbox (vite.config.ts, importScripts).
// Le Mac envoie { v, kind, sessionId, title, body, url, ts } quand une conversation attend l'utilisateur.
/* eslint-disable no-restricted-globals */

self.addEventListener("push", (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = { body: event.data ? event.data.text() : "" };
  }
  // langue de l'app, jointe par le serveur (un service worker n'a pas accès aux réglages de la page)
  const [permission, question, reply] =
    d.lang === "en" ? ["Needs your approval", "Has a question for you", "Waiting for your reply"] : ["Attend ta validation", "Te pose une question", "Attend ta réponse"];
  const lead = d.kind === "permission" ? permission : d.kind === "question" ? question : d.kind === "test" ? "Test" : reply;
  const title = d.title || "agenthub";
  const body = d.body ? `${lead} · ${d.body}` : lead;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: d.sessionId || "agent-hub",
      renotify: true,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      timestamp: d.ts ? Date.parse(d.ts) : Date.now(),
      data: { url: d.url || (d.sessionId ? `/#/s/${encodeURIComponent(d.sessionId)}` : "/"), sessionId: d.sessionId },
    }),
  );
});

// Toucher la notification : ouvrir (ou ramener au premier plan) l'app sur cette conversation.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/", self.location.origin).href;
  const sessionId = event.notification.data && event.notification.data.sessionId;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).origin !== self.location.origin) continue;
        try {
          await w.focus();
        } catch {
          // iOS peut refuser focus() : on navigue quand même
        }
        w.postMessage({ type: "open-session", sessionId, url });
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});

// Le service push a changé l'abonnement (rare) : l'app se réabonnera à la prochaine ouverture (src/lib/push.ts).
self.addEventListener("pushsubscriptionchange", () => {});
