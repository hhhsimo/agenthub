// Test des notifications Web Push (v0.8) contre le mock, avec le vrai service worker (app construite).
// Prérequis : `npm run build`, `MOCK_CONTRACT=0.8 npm run mock`, `npx vite preview --port 4174`.
// Puis : node scripts/push-check.mjs   (Edge réel : l'abonnement passe par le service push de Microsoft)
import puppeteer from "puppeteer-core";
import { browserPath } from "./browser.mjs";

const HUB = process.env.HUB_URL || "http://localhost:4174/";
const MOCK = process.env.MOCK_URL || "http://localhost:8788";
const H = { Authorization: "Bearer dev", "Content-Type": "application/json" };
const mock = async (path, init) => (await fetch(MOCK + path, { headers: H, ...init })).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ executablePath: browserPath(), headless: process.env.HEADFUL ? false : true, defaultViewport: { width: 1280, height: 800 } });
const ctx = browser.defaultBrowserContext();
await ctx.overridePermissions(new URL(HUB).origin, ["notifications"]);
const page = await browser.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

let failed = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name} — ${String(e.message).split("\n")[0]}`);
  }
}
const waitText = (t, timeout = 15000) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout }, t);
const clickText = async (text) => {
  await page.waitForFunction((t) => [...document.querySelectorAll("button")].some((b) => b.textContent.includes(t) && !b.disabled), { timeout: 15000 }, text);
  await page.evaluate((t) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(t) && !b.disabled).click(), text);
};

await page.goto(HUB);
await page.evaluate((m) => localStorage.setItem("agent-hub.settings.v1", JSON.stringify({ baseUrl: m, token: "dev" })), MOCK);
await page.goto(HUB + "#/settings", { waitUntil: "networkidle0" });
await page.evaluate(() => navigator.serviceWorker.ready);
await page.reload({ waitUntil: "networkidle0" });

await step("Réglages : bouton d'activation des notifications", () => waitText("Activer les notifications sur"));
await step("Activer → abonnement enregistré sur le Mac", async () => {
  await clickText("Activer les notifications sur");
  await waitText("Notifications activées", 20000);
  const r = await mock("/api/_mock/push");
  if (r.subscriptions.length !== 1) throw new Error(`${r.subscriptions.length} abonnement(s)`);
  console.log(`       endpoint : ${new URL(r.subscriptions[0].endpoint).host}`);
});
await step("Envoyer un test → accepté par le service push", async () => {
  await clickText("Envoyer un test");
  await waitText("Notification de test envoyée", 20000);
});
await step("présence : app visible signalée au Mac", async () => {
  const r = await mock("/api/_mock/push");
  if (!r.presence.some((p) => p.visible)) throw new Error(JSON.stringify(r.presence));
});

const before = (await mock("/api/_mock/push")).sent.length;
await step("app visible : pas de push pour une question", async () => {
  const projects = (await mock("/api/projects")).projects;
  await mock("/api/sessions", { method: "POST", body: JSON.stringify({ projectPath: projects[0].path, prompt: "question visible", permissionMode: "auto" }) });
  await sleep(2500);
  const r = await mock("/api/_mock/push");
  if (r.sent.length !== before) throw new Error(`${r.sent.length - before} push envoyé(s)`);
});

// app en arrière-plan : on simule la page cachée (iOS coupe aussi le socket ; ici on envoie visible:false)
await page.evaluate(() => {
  Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
});
await sleep(300);
let sid;
await step("app cachée : push « question » puis « input » en fin de tour", async () => {
  const projects = (await mock("/api/projects")).projects;
  sid = (await mock("/api/sessions", { method: "POST", body: JSON.stringify({ projectPath: projects[0].path, prompt: "question cachée", permissionMode: "bypassPermissions" }) })).session.id;
  await sleep(2500);
  let r = await mock("/api/_mock/push");
  const q = r.sent.slice(before).find((x) => x.payload.sessionId === sid && x.payload.kind === "question");
  if (!q) throw new Error("pas de push question");
  const pend = (await mock(`/api/sessions/${sid}`)).session.pendingRequests[0];
  await mock(`/api/sessions/${sid}/permissions/${pend.requestId}`, { method: "POST", body: JSON.stringify({ decision: "allow", answers: { [pend.questions[0].question]: "Simple" } }) });
  for (let i = 0; i < 40; i++) {
    r = await mock("/api/_mock/push");
    if (r.sent.some((x) => x.payload.sessionId === sid && x.payload.kind === "input")) break;
    await sleep(500);
  }
  const kinds = r.sent.filter((x) => x.payload.sessionId === sid).map((x) => x.payload.kind);
  if (!kinds.includes("input")) throw new Error(`push reçus : ${kinds.join(", ")}`);
  console.log(`       push : ${kinds.join(" → ")} · url ${r.sent.find((x) => x.payload.sessionId === sid).payload.url}`);
});

await step("toucher la notification (message du service worker) ouvre la conversation", async () => {
  await page.goto(HUB + "#/", { waitUntil: "networkidle0" });
  await page.evaluate(() => navigator.serviceWorker.ready);
  // même message que celui posté par push-sw.js au clic
  await page.evaluate((id) => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open-session", sessionId: id } })), sid);
  await page.waitForFunction((id) => location.hash === `#/s/${encodeURIComponent(id)}`, { timeout: 5000 }, sid);
});

await step("Désactiver → abonnement retiré du Mac", async () => {
  await page.goto(HUB + "#/settings", { waitUntil: "networkidle0" });
  await clickText("Désactiver");
  await waitText("Notifications coupées", 15000);
  const r = await mock("/api/_mock/push");
  if (r.subscriptions.length) throw new Error(`${r.subscriptions.length} abonnement(s) restant(s)`);
});

if (errors.length) console.log("  erreurs page :", errors);
await browser.close();
console.log(failed ? `\n${failed} échec(s)` : "\nTout est bon");
process.exit(failed ? 1 : 0);
