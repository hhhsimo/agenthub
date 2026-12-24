// Le vrai Codex dans un vrai terminal, contre une fausse API. Ignoré si Codex n'est pas installé (npm install -g @openai/codex).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { IS_WIN, sleep, startHub } from "./harness.mjs";
import { startMockOpenAI } from "./mock-openai.mjs";

const { codexBin } = await import("../dist/codex/engine.js");
const bin = codexBin();
if (!bin && process.env.REQUIRE_CODEX) throw new Error("Codex est installé par la CI mais agenthub ne le trouve pas");
const skip = bin ? false : "Codex n'est pas installé";
let h, api, id, codexHome;

before(async () => {
  if (skip) return;
  api = await startMockOpenAI();
  codexHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-codex-")));
  fs.writeFileSync(path.join(codexHome, "config.toml"), `model = "faux"\nmodel_provider = "faux"\ncheck_for_update_on_startup = false\n[model_providers.faux]\nname = "faux"\nbase_url = "${api.url}"\nwire_api = "responses"\n`);
  fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test-0000000000000000" }));
  h = await startHub({ mux: process.env.TEST_MUX || undefined, env: { CODEX_HOME: codexHome, CODEX_BIN: bin }, config: { engines: ["codex", "claude"] } });
}, { timeout: 60_000 });
after(async () => {
  if (skip) return;
  if (process.env.TEST_LOG) console.log(h?.log().slice(-6000));
  await h?.close();
  api?.close();
  // Codex laisse tourner un service partagé : arrêter celui de ce dossier jetable.
  spawnSync(bin, ["app-server", "daemon", "stop"], { env: { ...process.env, CODEX_HOME: codexHome }, timeout: 15_000, windowsHide: true });
  if (!IS_WIN) spawnSync("pkill", ["-f", path.basename(codexHome)]);
  try {
    fs.rmSync(codexHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* fichier encore ouvert : le dossier temporaire sera nettoyé plus tard */
  }
});
const show = async () => `\n${await h.screen(id).catch((e) => e.message)}\n${h.log().slice(-1500)}`;
const step = (name, fn, timeout = 60_000) => test(name, { timeout, skip }, async () => fn().catch(async (e) => { e.message += await show(); throw e; }));
const idle = () => h.status(id, "waiting_input");
const pending = () => h.until("demande", async () => (await h.session(id)).pendingRequests[0]);
const answer = (r, body) => h.call("POST", `/api/sessions/${id}/permissions/${r.requestId}`, body);
const say = async (text) => { await idle(); await h.call("POST", `/api/sessions/${id}/messages`, { text }); };

step("seules les IA choisies sont proposées, la préférée d'abord", async () => {
  const engines = await h.until("Codex prêt", async () => { const { engines: e } = await h.call("GET", "/api/engines"); return e[0].available && e; });
  assert.deepEqual(engines.map((e) => e.id), ["codex", "claude"]);
  await assert.rejects(h.call("POST", "/api/sessions", { engine: "gemini", projectPath: h.project }), { status: 400 });
});

step("lancer Codex : faire confiance au dossier, puis première réponse", async () => {
  const { session } = await h.call("POST", "/api/sessions", { engine: "codex", projectPath: h.project, prompt: "bonjour été", permissionMode: "default", openWindow: false });
  id = session.id;
  assert.equal(session.source, "tmux");
  const r = await pending();
  assert.equal(r.toolName, "Folder");
  await answer(r, { decision: "allow" });
  await h.until("réponse", async () => { const x = await h.texts(id); return x.includes("user/text: bonjour été") && x.includes("assistant/text: mock: bonjour été"); });
  // Windows : Codex demande quelle protection (« sandbox ») utiliser. Pas de carte dans l'app, on répond par les touches.
  if (IS_WIN) {
    const s = await h.until("écran suivant", async () => { const x = await h.session(id); return x.status !== "running" && x; });
    if (s.status === "waiting_permission") {
      assert.equal(s.pendingRequests.length, 0);
      assert.match(await h.screen(id), /sandbox/i);
      await h.call("POST", `/api/sessions/${id}/keys`, { keys: ["Down", "Enter"] });
    }
  }
  await idle();
});

step("message de plusieurs lignes", async () => {
  await say("ligne un\nligne deux « ça marche »");
  await h.until("réponse", async () => (await h.texts(id)).some((t) => t.startsWith("assistant/text: mock: ligne un") && t.includes("ligne deux « ça marche »")));
});

step("refuser puis autoriser une commande", async () => {
  await say("DEHORS git --version");
  let r = await pending();
  assert.match(r.title, /git --version/);
  await answer(r, { decision: "deny" });
  await sleep(1500);
  await say("DEHORS git --version");
  r = await pending();
  await answer(r, { decision: "allow" });
  await h.until("commande exécutée", async () => (await h.texts(id)).some((t) => t.startsWith("tool/tool_result") && t.includes("git version")));
  await h.until("fin", async () => (await h.texts(id)).includes("assistant/text: mock: fait"));
});

step("interrompre", async () => {
  await say("LENT");
  await h.status(id, "running");
  await sleep(2500);
  await h.call("POST", `/api/sessions/${id}/interrupt`);
  await sleep(2000);
  await idle();
});

step("la session survit à un redémarrage du serveur, et reste celle de Codex", async () => {
  await h.restart();
  const s = await h.until("session retrouvée", async () => (await h.call("GET", "/api/sessions")).sessions.find((x) => x.id === id && x.status !== "done"));
  assert.equal(s.engine, "codex");
  assert.equal((await h.call("GET", "/api/sessions")).sessions.filter((x) => x.status !== "done").length, 1, "pas prise aussi pour Claude Code");
  await say("toujours là");
  await h.until("réponse", async () => (await h.texts(id)).includes("assistant/text: mock: toujours là"));
}, 90_000);

step("le dossier est reconnu comme projet de Codex", async () => {
  const p = await h.until("projet", async () => (await h.call("GET", "/api/projects")).projects.find((x) => x.path === h.project && x.agents?.some((a) => a.engine === "codex")), 45_000);
  assert.ok(p.agents.find((a) => a.engine === "codex").conversations >= 1);
});

step("fermer, reprendre, puis passer le travail à Claude", async () => {
  await idle();
  const before = (await h.session(id)).codexSessionId;
  await h.call("DELETE", `/api/sessions/${id}`);
  await h.until("Codex prêt", async () => (await h.call("GET", "/api/engines")).engines[0].available);
  id = (await h.call("POST", "/api/sessions", { resumeFrom: id, runIn: "terminal", permissionMode: "default", openWindow: false })).session.id;
  await say("suite");
  await h.until("réponse", async () => (await h.texts(id)).includes("assistant/text: mock: suite"));
  assert.equal((await h.session(id)).codexSessionId, before);
  await idle();
  const old = id;
  id = (await h.call("POST", `/api/sessions/${id}/handoff`, { engine: "claude", openWindow: false })).session.id;
  assert.match((await h.session(id)).title, /^(Suite|Next) · /);
  const file = await h.until("consigne reçue", async () => (await h.texts(id)).find((t) => t.startsWith("user/text"))?.match(/\S.*?[^\s:]\S*handoffs\S+\.md/)?.[0]);
  const md = fs.readFileSync(path.join(h.root, "hub-home", "handoffs", path.basename(file.replaceAll("\\", "/"))), "utf8");
  assert.match(md, /Codex/);
  assert.match(md, /toujours là/);
  assert.doesNotMatch(md, /token-de-test-0123456789/);
  await h.call("DELETE", `/api/sessions/${id}`);
  await h.call("DELETE", `/api/sessions/${old}`);
}, 120_000);

step("Windows : même nom de programme qu'ailleurs", async () => assert.match(bin, IS_WIN ? /codex\.exe$/i : /codex$/));
