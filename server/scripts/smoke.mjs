#!/usr/bin/env node
// Client de test minimal : lance une session et affiche le flux WS.
// Usage : node scripts/smoke.mjs <projectPath> "<prompt>" [--allow|--deny] [--url http://127.0.0.1:8787]
//   --allow : autorise automatiquement chaque permission (et répond 1re option aux questions)
//   --deny  : refuse chaque permission
//   (sans option : demande au clavier y/n)
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (fs.existsSync(path.join(root, ".env"))) process.loadEnvFile(path.join(root, ".env"));

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);
const [projectPath, prompt] = args.filter((a, i) => !a.startsWith("--") && !(args[i - 1] ?? "").startsWith("--url"));
const base = opt("--url", `http://127.0.0.1:${process.env.PORT ?? 8787}`);
const token = process.env.AGENT_HUB_TOKEN;
if (!projectPath || !prompt) {
  console.error('Usage : node scripts/smoke.mjs <projectPath> "<prompt>" [--allow|--deny]');
  process.exit(1);
}

const api = async (method, p, body) => {
  const headers = { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) };
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${r.status} ${JSON.stringify(j)}`);
  return j;
};
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`);
let sessionId;
let deltaOpen = false;
let gotResult = false;

ws.onmessage = async (e) => {
  const ev = JSON.parse(e.data);
  const d = ev.data;
  if (ev.type === "hello") {
    console.log(`✓ WS connecté (contrat ${d.contractVersion})`);
    const { session } = await api("POST", "/api/sessions", { projectPath, prompt });
    sessionId = session.id;
    console.log(`✓ session ${session.id} (${session.status})`);
    return;
  }
  if (d?.sessionId && d.sessionId !== sessionId && d.session?.id !== sessionId && d.message?.sessionId !== sessionId && d.request?.sessionId !== sessionId) return;
  if (ev.type === "message.delta") {
    if (!deltaOpen) process.stdout.write("  … ");
    deltaOpen = true;
    process.stdout.write(d.delta);
    return;
  }
  if (deltaOpen) process.stdout.write("\n");
  deltaOpen = false;
  switch (ev.type) {
    case "message": {
      const m = d.message;
      const body = m.text ?? m.tool?.summary ?? m.toolResult?.content?.slice(0, 200) ?? JSON.stringify(m.result);
      console.log(`[#${m.seq} ${m.role}/${m.kind}] ${body}`);
      if (m.kind === "result") gotResult = true;
      break;
    }
    case "session.status":
      console.log(`→ statut ${d.previous} → ${d.status}${d.error ? ` (${d.error})` : ""}`);
      if ((d.status === "waiting_input" && gotResult) || d.status === "error") {
        const { session } = await api("GET", `/api/sessions/${sessionId}`);
        {
          const h = await api("GET", `/api/sessions/${sessionId}/messages`);
          console.log(`✓ fin du tour — ${h.messages.length} messages en historique, coût ${session.stats.costUsd.toFixed(4)} $`);
          await api("DELETE", `/api/sessions/${sessionId}`);
        }
      }
      break;
    case "permission.request": {
      const r = d.request;
      console.log(`⚠ ${r.kind} : ${r.title}`);
      let body;
      if (r.kind === "question") {
        const answers = Object.fromEntries(r.questions.map((q) => [q.question, q.options[0]?.label ?? "ok"]));
        body = flag("--deny") ? { decision: "deny" } : { decision: "allow", answers };
      } else if (flag("--allow")) body = { decision: "allow" };
      else if (flag("--deny")) body = { decision: "deny", message: "Refusé (test)" };
      else body = { decision: (await rl.question("  autoriser ? [y/N] ")).trim().toLowerCase() === "y" ? "allow" : "deny" };
      await api("POST", `/api/sessions/${sessionId}/permissions/${r.requestId}`, body);
      break;
    }
    case "permission.resolved":
      console.log(`  ✓ ${d.decision} (${d.by})`);
      break;
    case "session.done":
      console.log(`■ session terminée (${d.reason})`);
      ws.close();
      rl.close();
      break;
    case "error":
      console.log(`✗ ${d.code}: ${d.message}`);
      break;
  }
};
ws.onerror = (e) => {
  console.error("✗ WS", e.message ?? e);
  process.exit(1);
};
