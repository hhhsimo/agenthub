// Terminal à distance : le vrai Claude Code dans un vrai terminal, piloté par l'API comme depuis le téléphone.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { after, before, test } from "node:test";
import { SERVER, sleep, startHub } from "./harness.mjs";

let h, id;
before(async () => (h = await startHub({ mux: process.env.TEST_MUX || undefined })), { timeout: 60_000 });
after(async () => {
  if (process.env.TEST_LOG) console.log(h?.log().slice(-6000));
  await h?.close();
});
const show = async () => `\n${await h.screen(id).catch((e) => e.message)}\n${h.log().slice(-1500)}`;
const step = (name, fn, timeout = 60_000) => test(name, { timeout }, async () => fn().catch(async (e) => { e.message += await show(); throw e; }));

step("la machine annonce des terminaux pilotables", async () => {
  const { features } = await h.call("GET", "/api/health");
  assert.equal(features.terminal, true);
});

step("lancer Claude Code dans un terminal avec une consigne", async () => {
  const { session } = await h.call("POST", "/api/sessions", { projectPath: h.project, prompt: "bonjour été", runIn: "terminal", permissionMode: "default", openWindow: false });
  id = session.id;
  assert.equal(session.source, "tmux");
  await h.until("consigne reçue et réponse", async () => {
    const x = await h.texts(id);
    return x.includes("user/text: bonjour été") && x.some((t) => t.startsWith("assistant/text: mock:"));
  });
  await h.status(id, "waiting_input");
});

step("l'écran du terminal est lisible à distance", async () => {
  const s = await h.call("GET", `/api/sessions/${id}/screen`);
  assert.match(s.text, /bonjour été/);
  assert.match(s.text, /❯/);
  assert.ok(s.cols >= 80 && s.rows >= 20);
});

step("envoyer un message de plusieurs lignes", async () => {
  await h.call("POST", `/api/sessions/${id}/messages`, { text: "ligne un\nligne deux « ça marche »" });
  await h.until("réponse", async () => (await h.texts(id)).some((t) => t.startsWith("assistant/text: mock:") && t.includes("ligne un") && t.includes("ligne deux « ça marche »")));
  await h.status(id, "waiting_input");
});

// Un client doit être connecté pour que la demande attende le hub (sinon elle reste dans le terminal).
const online = async (fn) => {
  const ws = new WebSocket(`${h.base.replace("http", "ws")}/ws?token=token-de-test-0123456789`);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  try {
    return await fn();
  } finally {
    ws.close();
  }
};
const pending = () => h.until("demande de permission", async () => (await h.session(id)).pendingRequests[0], 40_000);

step("autoriser une commande depuis le hub", () => online(async () => {
  await h.call("POST", `/api/sessions/${id}/messages`, { text: "OUTIL git init autorise" });
  const r = await pending();
  assert.match(r.title, /git init autorise/);
  await h.call("POST", `/api/sessions/${id}/permissions/${r.requestId}`, { decision: "allow" });
  await h.until("résultat de l'outil", async () => (await h.texts(id)).some((t) => t.includes("outil terminé") && /init|dépôt|repository/i.test(t)));
  await h.status(id, "waiting_input");
}));

step("refuser une commande depuis le hub", () => online(async () => {
  await h.call("POST", `/api/sessions/${id}/messages`, { text: "OUTIL git init refuse" });
  const r = await pending();
  await h.call("POST", `/api/sessions/${id}/permissions/${r.requestId}`, { decision: "deny", message: "non merci" });
  await h.until("refus reçu par Claude", async () => (await h.texts(id)).some((t) => t.includes("non merci")));
  await h.status(id, "waiting_input");
}));

step("répondre à une boîte de dialogue avec les touches (Échap)", async () => {
  await h.call("POST", `/api/sessions/${id}/messages`, { text: "OUTIL git init touches" });
  await h.until("boîte de dialogue", async () => /Do you want to|Esc to cancel/.test(await h.screen(id)));
  await h.call("POST", `/api/sessions/${id}/keys`, { keys: ["Escape"] });
  await h.status(id, "waiting_input");
});

step("une fenêtre s'y attache, puis se ferme sans arrêter Claude", async () => {
  if ((process.env.TEST_MUX || (process.platform === "win32" && "pty")) !== "pty") return; // tmux : attach-session
  const name = (await h.session(id)).tmux.target.split(":")[0];
  const w = spawn(process.execPath, [path.join(SERVER, "dist", "ptymux", "attach.js"), name], { env: { ...process.env, AGENT_HUB_HOME: path.join(h.root, "hub-home") }, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  w.stdout.on("data", (d) => (out += d));
  await h.until("affichage", async () => out.includes("refuse"));
  w.kill();
  await sleep(500);
  assert.notEqual((await h.session(id)).status, "done");
});

step("le terminal survit à un redémarrage du serveur", async () => {
  await h.restart();
  const s = await h.until("session retrouvée", async () => (await h.call("GET", "/api/sessions")).sessions.find((x) => x.id === id && x.status !== "done"));
  assert.equal(s.projectPath, h.project);
  await h.call("POST", `/api/sessions/${id}/messages`, { text: "toujours là" });
  await h.until("réponse", async () => (await h.texts(id)).some((t) => t.startsWith("assistant/text: mock:") && t.includes("toujours là")));
  await h.status(id, "waiting_input");
}, 90_000);

step("fermer depuis le hub, puis reprendre la conversation dans un nouveau terminal", async () => {
  await h.call("DELETE", `/api/sessions/${id}`);
  assert.equal((await h.session(id)).status, "done");
  const { session } = await h.call("POST", "/api/sessions", { projectPath: h.project, resumeFrom: id, runIn: "terminal", permissionMode: "default", openWindow: false });
  id = session.id;
  await h.until("historique affiché", async () => /toujours là/.test(await h.screen(id)));
  await h.call("POST", `/api/sessions/${id}/messages`, { text: "suite" });
  await h.until("réponse", async () => (await h.texts(id)).some((t) => t.startsWith("assistant/text: mock:") && t.includes("suite")));
  await h.call("DELETE", `/api/sessions/${id}`);
  assert.equal((await h.session(id)).status, "done");
}, 90_000);

step("Windows : la fenêtre s'ouvre sur l'écran du PC, et se ferme avec la session", async () => {
  if (process.platform !== "win32") return; // macOS : ouvrirait l'appli Terminal de la personne qui lance les tests
  const { session } = await h.call("POST", "/api/sessions", { projectPath: h.project, prompt: "fenêtre", runIn: "terminal", permissionMode: "default", openWindow: true });
  id = session.id;
  process.env.AGENT_HUB_HOME = path.join(h.root, "hub-home");
  const { info } = await import("../dist/ptymux/client.js");
  const pane = `%p-${session.tmux.target.split(":")[0]}`;
  const { clients } = await h.until("fenêtre attachée", async () => { const i = await info(pane); return i.clients.length ? i : false; });
  await h.call("POST", `/api/sessions/${id}/terminal`); // « Voir sur le PC »
  assert.equal((await info(pane)).clients.length, 1, "la fenêtre existante est réutilisée");
  await h.call("DELETE", `/api/sessions/${id}`);
  await h.until("fenêtre fermée", async () => { try { process.kill(clients[0], 0); return false; } catch { return true; } });
});
