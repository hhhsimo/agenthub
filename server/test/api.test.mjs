// L'API sur le vrai système : accès, projets, machine, écran, agents du hub, reprise d'une conversation.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { IS_WIN, startHub } from "./harness.mjs";

let h;
before(async () => (h = await startHub()), { timeout: 60_000 });
after(() => h?.close());
const step = (name, fn, timeout = 60_000) => test(name, { timeout }, fn);

step("sans token : refusé ; le lien de santé reste public", async () => {
  assert.equal((await h.call("GET", "/api/projects", undefined, { token: "", raw: true })).status, 401);
  assert.equal((await h.call("GET", "/api/projects", undefined, { token: "x".repeat(24), raw: true })).status, 401);
  const j = await h.call("GET", "/api/health", undefined, { token: "" });
  assert.equal(j.platform, process.platform);
});

step("projets : trouvés dans le dossier configuré", async () => {
  const { projects } = await h.call("GET", "/api/projects");
  const p = projects.find((x) => x.path === h.project);
  assert.ok(p, JSON.stringify(projects));
  assert.equal(p.gitBranch, "main");
  await assert.rejects(h.call("POST", "/api/sessions", { projectPath: path.dirname(h.root), prompt: "x" }), { status: 403 });
});

step("machine : processeur, mémoire, ports", async () => {
  const s = await h.call("GET", "/api/system");
  assert.ok(s.memory.totalBytes > 0 && s.memory.usedBytes > 0 && s.cpu.cores > 0);
  assert.ok(Array.isArray(s.ports));
});

step("écran : liste et capture JPEG", async () => {
  const { displays } = await h.call("GET", "/api/screen/displays");
  assert.ok(displays.length >= 1 && displays[0].main && displays[0].width > 0, JSON.stringify(displays));
  const r = await h.call("GET", `/api/screen/shot?maxWidth=640&display=${displays[0].id}`, undefined, { raw: true });
  if (r.status === 403 && !IS_WIN) return; // macOS : autorisation d'enregistrement de l'écran absente
  assert.equal(r.status, 200, await r.clone().text().catch(() => ""));
  const b = Buffer.from(await r.arrayBuffer());
  assert.deepEqual([...b.subarray(0, 2)], [0xff, 0xd8]);
  assert.ok(Array.isArray((await h.call("GET", "/api/screen/windows")).windows));
  assert.ok((await h.call("GET", "/api/apps")).apps.length > 3);
});

step("fichiers : une image du projet, et rien d'autre", async () => {
  const png = path.join(h.project, "image test.png");
  fs.writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  assert.equal((await h.call("GET", `/api/files?path=${encodeURIComponent(png)}`, undefined, { raw: true })).status, 200);
  assert.equal((await h.call("GET", `/api/files?path=${encodeURIComponent(path.join(h.project, "package.json"))}`, undefined, { raw: true })).status, 415);
});

let id;
step("agent du hub : réponse, permission accordée", async () => {
  const { session } = await h.call("POST", "/api/sessions", { projectPath: h.project, prompt: "OUTIL git init hub", permissionMode: "default" });
  id = session.id;
  const r = await h.until("permission", async () => (await h.session(id)).pendingRequests[0]);
  await h.call("POST", `/api/sessions/${id}/permissions/${r.requestId}`, { decision: "allow" });
  await h.status(id, "waiting_input");
  assert.ok((await h.texts(id)).some((t) => t.includes("outil terminé")), (await h.texts(id)).join("\n"));
  assert.ok(fs.existsSync(path.join(h.project, "hub", ".git")));
});

step("reprendre une conversation passée dans le hub (contrat 0.15)", async () => {
  const claude = (await h.session(id)).claudeSessionId;
  await h.call("DELETE", `/api/sessions/${id}`);
  const p = (await h.call("GET", "/api/projects")).projects.find((x) => x.path === h.project);
  const { conversations } = await h.call("GET", `/api/projects/${p.id}/conversations`);
  assert.ok(conversations.some((c) => c.claudeSessionId === claude), JSON.stringify(conversations));
  const { session } = await h.call("POST", "/api/sessions", { projectPath: h.project, resumeFrom: `claude:${claude}`, runIn: "sdk", permissionMode: "default" });
  await h.call("POST", `/api/sessions/${session.id}/messages`, { text: "on continue" });
  await h.until("réponse", async () => (await h.texts(session.id)).some((t) => t.startsWith("assistant/text: mock:") && t.includes("on continue")));
  assert.equal((await h.session(session.id)).claudeSessionId, claude);
});

step("messages dans la langue de l'app (contrat 0.16)", async () => {
  const ask = async (lang) => (await fetch(`${h.base}/api/sessions/inconnue`, { headers: { Authorization: "Bearer token-de-test-0123456789", "Accept-Language": lang } }).then((r) => r.json())).error.message;
  assert.equal(await ask("en"), "Unknown session");
  assert.equal(await ask("fr-CA,fr;q=0.9"), "Session inconnue");
  assert.equal(await ask("de-DE,de;q=0.9"), "Unknown session"); // autre langue : anglais
});
