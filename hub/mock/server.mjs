// Serveur factice qui respecte docs/API.md — pour développer l'app sans vrai serveur ni compte.
// Lancement : npm run mock   (port 8788, token "dev" ; PORT=… TOKEN=… pour changer)
// MOCK_CONTRACT=0.6 : simule un serveur plus ancien. MOCK_PLATFORM=win32, MOCK_TERMINAL=0, MOCK_HERMES=0 : voir plus bas.
import http from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.TOKEN || "dev";
const CONTRACT_VERSION = process.env.MOCK_CONTRACT || "0.17";
// v0.15 : système simulé. MOCK_PLATFORM=win32 → chemins et textes d'un PC Windows ; MOCK_TERMINAL=0 → sans terminal pilotable.
const PLATFORM = process.env.MOCK_PLATFORM || "darwin";
const V15 = Number(CONTRACT_VERSION.split(".")[1]) >= 15;
const HOST_INFO = V15 ? { platform: PLATFORM, features: { terminal: process.env.MOCK_TERMINAL !== "0", screen: true, transcribe: true } } : {};
/** Chemin dans le dossier personnel simulé : home("Desktop/x") → /Users/me/Desktop/x ou C:\\Users\\me\\Desktop\\x */
const home = (rel) => (PLATFORM === "win32" ? `C:\\Users\\me${rel ? `\\${rel.replaceAll("/", "\\")}` : ""}` : `/Users/me${rel ? `/${rel}` : ""}`);
const SEP = PLATFORM === "win32" ? "\\" : "/";
const HOST = PLATFORM === "darwin" ? "Mac" : "PC";
const V6 = Number(CONTRACT_VERSION.split(".")[1]) >= 6; // v0.6 inclus dès que MOCK_CONTRACT ≥ 0.6
const V7 = Number(CONTRACT_VERSION.split(".")[1]) >= 7;
const V8 = Number(CONTRACT_VERSION.split(".")[1]) >= 8;
const V9 = Number(CONTRACT_VERSION.split(".")[1]) >= 9;
const V11 = Number(CONTRACT_VERSION.split(".")[1]) >= 11;
const V13 = Number(CONTRACT_VERSION.split(".")[1]) >= 13; // contexte maximal au chargement + choix
// v0.11 : modèles LM Studio (les modèles Hermes + un embedding), chargés / éjectés
const EMBED = { id: "text-embedding-nomic", name: "Nomic Embed v1.5", loaded: true, sizeBytes: 0.3e9, type: "embedding" };
function localModels() {
  const all = [...HERMES_MODELS, EMBED];
  const models = all
    .map((m) => {
      const ss = [...sessions.values()].filter((s) => s.engine === "hermes" && s.model === m.id && s.status !== "done");
      return {
        id: m.id,
        name: m.name,
        type: m.type ?? (m.vision ? "vlm" : "llm"),
        sizeBytes: m.sizeBytes,
        params: m.name.match(/\d+B/)?.[0],
        quantization: m.quantization,
        format: "gguf",
        loaded: m.loaded,
        ...(V13 ? { maxContextLength: m.maxContextLength ?? 262144 } : {}),
        instances: m.loaded ? [{ id: `${m.id}:1`, contextLength: m.contextLength }] : [],
        activeSessions: ss.length,
        busy: ss.some((s) => s.status === "running" || s.status === "waiting_permission") || m.cache === "warming",
      };
    })
    .sort((a, b) => Number(b.loaded) - Number(a.loaded) || a.name.localeCompare(b.name));
  const loadedBytes = models.filter((m) => m.loaded).reduce((n, m) => n + m.sizeBytes, 0);
  return { running: process.env.MOCK_HERMES !== "0", memory: { totalBytes: 64 * 2 ** 30, usedBytes: 14 * 2 ** 30 + loadedBytes }, loadedBytes, models };
}

// ---------- v0.9 : moteurs, limites Claude ----------
const HERMES_MODELS = [
  { id: "qwen/qwen3.8-27b", name: "Qwen3.8 27B", loaded: true, vision: false, contextLength: 131072, quantization: "4bit", arch: "qwen3_5", sizeBytes: 16e9 },
  { id: "google/gemma-4-12b", name: "Gemma 4 12B", loaded: false, vision: true, contextLength: 65536, quantization: "Q8_0", arch: "gemma4", sizeBytes: 13e9, reasoningOptions: ["off", "low", "high"], defaultReasoning: "low" },
];
/** MOCK_ENGINES=codex,gemini : IA choisies à l'installation (toutes par défaut). */
const ENGINES = process.env.MOCK_ENGINES?.split(",");
const engines = () => [
  {
    id: "claude",
    name: "Claude Code",
    available: true,
    runIn: ["sdk", "terminal"],
    permissionModes: ["auto", "acceptEdits", "default", "plan"],
    defaultPermissionMode: "auto",
    models: [
      { id: "default", name: "Par défaut (recommandé)", description: "Opus 5.5", resolvedModel: "claude-opus-5-5", loaded: true, vision: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
      { id: "sonnet", name: "Sonnet", description: "Sonnet 5.5, rapide", resolvedModel: "claude-sonnet-5-5", loaded: true, vision: true, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" },
      { id: "haiku", name: "Haiku", description: "Haiku 5.5, le plus rapide", resolvedModel: "claude-haiku-5-5", loaded: true, vision: true },
    ],
  },
  {
    id: "hermes",
    name: "Hermes · LM Studio",
    available: process.env.MOCK_HERMES !== "0",
    ...(process.env.MOCK_HERMES === "0" ? { reason: "LM Studio n'est pas lancé sur le Mac" } : {}),
    version: "0.17.0",
    runIn: ["sdk"],
    permissionModes: ["bypassPermissions", "auto", "acceptEdits", "default"],
    defaultPermissionMode: "bypassPermissions",
    defaultModel: HERMES_MODELS[0].id,
    models: HERMES_MODELS,
  },
  // v0.17 : Gemini (Antigravity CLI), toujours dans un terminal
  {
    id: "gemini",
    name: "Gemini · Antigravity",
    available: process.env.MOCK_GEMINI !== "0",
    ...(process.env.MOCK_GEMINI === "0" ? { reason: "Antigravity CLI (agy) n'est pas installé sur le Mac" } : {}),
    version: "1.6.3",
    runIn: ["terminal"],
    permissionModes: ["auto", "acceptEdits", "default", "plan"],
    defaultPermissionMode: "auto",
    models: [
      { id: "gemini-helium-high", name: "Gemini Helium (High)", loaded: true, vision: true },
      { id: "gemini-helium-low", name: "Gemini Helium (Low)", loaded: true, vision: true },
    ],
  },
  // v0.17 : Codex CLI, toujours dans un terminal
  {
    id: "codex",
    name: "Codex · ChatGPT",
    available: process.env.MOCK_CODEX !== "0",
    ...(process.env.MOCK_CODEX === "0" ? { reason: "Pas connecté : tape « codex login » dans Terminal (ChatGPT Plus ou plus)" } : {}),
    version: "0.180.0",
    runIn: ["terminal"],
    permissionModes: ["auto", "acceptEdits", "default"],
    defaultPermissionMode: "auto",
    models: [{ id: "gpt-6-sol", name: "GPT-6-Sol", loaded: true, vision: true, effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" }],
  },
];
const usage = {
  available: true,
  plan: "max",
  windows: [
    { kind: "session", group: "session", label: "Session (5 h)", percent: 34, resetsAt: new Date(Date.now() + 2.3 * 3600e3).toISOString(), severity: "normal", active: true },
    { kind: "weekly_all", group: "weekly", label: "Semaine", percent: 61, resetsAt: new Date(Date.now() + 3.5 * 86400e3).toISOString(), severity: "normal" },
    { kind: "weekly_scoped", group: "weekly", label: "Semaine · Opus", percent: 82, resetsAt: new Date(Date.now() + 3.5 * 86400e3).toISOString(), severity: "warning", projectedFullAt: new Date(Date.now() + 1.2 * 86400e3).toISOString(), ratePerHour: 0.6 },
  ],
  breakdown: [{ label: "Claude Code", percent: 48 }, { label: "Chats", percent: 13 }],
  fetchedAt: new Date().toISOString(),
};
function bumpUsage() {
  usage.windows[0].percent = Math.min(100, usage.windows[0].percent + 3);
  usage.windows[1].percent = Math.min(100, usage.windows[1].percent + 1);
  usage.fetchedAt = new Date().toISOString();
  setTimeout(() => emit("usage.updated", { usage }), 300);
}
// image servie par GET /api/files (le mock renvoie l'icône de l'app pour tout chemin image)
const MOCK_IMAGE = new URL("../public/icon-512.png", import.meta.url);
const MOCK_SHOT = home("Desktop/api-server/capture-ecran.png");
const MOCK_LOGO = home("Desktop/api-server/logo.png");

// ---------- v0.8 : Web Push (vraies notifications via web-push, clés VAPID éphémères du mock) ----------
let webpush = null;
if (V8) {
  try {
    webpush = (await import("web-push")).default;
    const k = webpush.generateVAPIDKeys();
    webpush.setVapidDetails("mailto:mock@agent-hub.local", k.publicKey, k.privateKey);
    webpush._publicKey = k.publicKey;
  } catch (e) {
    console.log("[mock] web-push indisponible, push simulé seulement :", e.message);
  }
}
/** endpoint → { subscription, deviceId, label } */
const pushSubs = new Map();
/** ws → { deviceId, visible, sessionId } */
const presence = new Map();
const pushLog = []; // envoyés (pour les tests e2e : GET /api/_mock/push)
async function sendPush(sub, payload) {
  pushLog.push({ endpoint: sub.subscription.endpoint, deviceId: sub.deviceId, payload });
  if (!webpush || /^https:\/\/mock\./.test(sub.subscription.endpoint)) return;
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload), { TTL: 3600, urgency: "high", topic: String(payload.sessionId || "test").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) });
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) pushSubs.delete(sub.subscription.endpoint);
    throw e;
  }
}
function pushAttention(s, kind, body) {
  if (!V8 || (s.source === "terminal" && kind !== "permission")) return;
  const visibleDevices = new Set([...presence.entries()].filter(([ws, p]) => ws.readyState === 1 && p.visible).map(([, p]) => p.deviceId));
  const payload = { v: 1, kind, sessionId: s.id, title: s.title, body: String(body || "").replace(/\s+/g, " ").slice(0, 120), url: `/#/s/${s.id}`, ts: now() };
  for (const sub of pushSubs.values()) if (!visibleDevices.has(sub.deviceId)) sendPush(sub, payload).catch((e) => console.log("[mock] push échoué :", e.statusCode || e.message));
}
const TMUX_KEYS = new Set(["Up", "Down", "Left", "Right", "Enter", "Escape", "Tab", "BTab", "C-c", "Space"]);
const SERVER_VERSION = `mock-${CONTRACT_VERSION}.0`;
const startedAt = new Date().toISOString();
const ALWAYS_ASK = new Set(["Bash", "Edit", "Write"]);

const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- état ----------
const projects = ["agenthub", "api-server", "mobile-app", "scraper", "landing-v2", "docs-site"].map((id) => ({
  id,
  name: id,
  path: home(`Desktop/${id}`),
  exists: true,
  gitBranch: "main",
  activeSessions: 0,
  // v0.17 : agents déjà utilisés dans ce dossier
  ...(id === "docs-site" ? { agents: [{ engine: "claude", conversations: 2 }, { engine: "codex", conversations: 1 }] } : {}),
}));
// un Bureau bien rempli : dossiers sans git, vieux projets, un dossier « groupe » (champs v0.6, optionnels)
const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
for (const [name, extra] of [
  ["price-alerts", { git: false, lastActivityAt: daysAgo(3), stack: ["python"] }],
  ["video-tools", { git: false, lastActivityAt: daysAgo(5), stack: ["python"] }],
  ["habit-tracker", { gitBranch: "main", lastActivityAt: daysAgo(40), stack: ["swift"] }],
  ["invoice-app", { gitBranch: "main", lastActivityAt: daysAgo(70), stack: ["node"] }],
  ["old-game", { gitBranch: "main", lastActivityAt: daysAgo(120) }],
  // v0.6 : dossiers trouvés via l'historique Claude Code (~/.claude/projects), hors du Bureau
  ["site-boulangerie", { gitBranch: "main", dir: "Documents/clients", lastClaudeAt: daysAgo(20), claudeConversations: 6, stack: ["node"] }],
  ["app-garage", { git: false, dir: "Documents/clients", lastClaudeAt: daysAgo(90), claudeConversations: 2 }],
  ["dotfiles", { gitBranch: "main", dir: "", lastClaudeAt: daysAgo(2), claudeConversations: 3 }],
  ["vieux-prototype", { git: false, dir: "Documents", lastClaudeAt: daysAgo(200), claudeConversations: 1, exists: false }],
]) {
  const inHistoryOnly = extra.dir !== undefined;
  if (!V6 && (extra.git === false || inHistoryOnly)) continue; // v0.5 : seulement les sous-dossiers git de ~/Desktop
  const { dir, ...fields } = extra;
  const path = home(`${dir === undefined ? "Desktop" : dir}${dir === "" ? "" : "/"}${name}`);
  projects.push({ id: name, name, path, exists: true, activeSessions: 0, ...(V6 ? fields : { gitBranch: extra.gitBranch }) });
}
if (V6) for (const p of projects) p.git ??= true;
/** v0.6 : conversations passées par projet (transcripts), les plus récentes d'abord */
const conversations = new Map(
  V6
    ? [
        ["price-alerts", [
          { claudeSessionId: "c-pr-1", title: "Alerte quand un token dépasse 50 k de volume", startedAt: daysAgo(3), updatedAt: daysAgo(3), messageCount: 42 },
          { claudeSessionId: "c-pr-2", title: "Jeux tech coin encore viables", startedAt: daysAgo(12), updatedAt: daysAgo(11), messageCount: 118 },
        ]],
        ["api-server", [{ claudeSessionId: "c-api-1", title: "Migration Postgres 16", startedAt: daysAgo(8), updatedAt: daysAgo(8), messageCount: 27 }]],
      ]
    : [],
);
/** @type {Map<string, any>} */
const sessions = new Map();
/** @type {Map<string, any[]>} */
const messages = new Map();
/** @type {Map<string, {request:any, resolve:(d:any)=>void}>} */
const pending = new Map();
let eventId = 0;

// ---------- WS ----------
const clients = new Set();
function emit(type, data) {
  const ev = JSON.stringify({ type, eventId: ++eventId, ts: now(), data });
  for (const ws of clients) if (ws.readyState === 1) ws.send(ev);
}

function publicSession(s) {
  const { _rt, ...rest } = s;
  return { ...rest, pendingRequests: [...pending.values()].filter((p) => p.request.sessionId === s.id).map((p) => p.request) };
}
function refreshProjects() {
  for (const p of projects) p.activeSessions = [...sessions.values()].filter((s) => s.projectId === p.id && s.status !== "done").length;
}

function setStatus(s, status, error) {
  const previous = s.status;
  if (previous === status && !error) return;
  s.status = status;
  s.error = status === "error" ? error : undefined;
  s.updatedAt = now();
  emit("session.status", { sessionId: s.id, status, previous, ...(error ? { error } : {}) });
  if (status === "waiting_input" && previous === "running" && !s._rt.asking) {
    const last = [...(messages.get(s.id) ?? [])].reverse().find((m) => m.role === "assistant" && m.kind === "text");
    pushAttention(s, "input", last?.text);
  }
  if (status === "done") emit("session.done", { sessionId: s.id, reason: "closed" });
  refreshProjects();
}

function addMessage(s, draft) {
  const list = messages.get(s.id);
  const m = { id: randomUUID(), sessionId: s.id, seq: list.length + 1, ts: now(), ...draft };
  list.push(m);
  s.lastSeq = m.seq;
  s.updatedAt = m.ts;
  const previewText = m.text ?? m.tool?.summary ?? m.toolResult?.content ?? (m.result ? `Tour terminé (${m.result.subtype})` : "");
  s.lastMessage = { role: m.role, kind: m.kind, text: String(previewText).replace(/\s+/g, " ").slice(0, 200), ts: m.ts };
  emit("message", { message: m });
  if (m.kind === "tool_use") emit("tool_use", { sessionId: s.id, messageId: m.id, tool: m.tool });
  return m;
}

function summarize(name, input) {
  const target = input.command ?? input.file_path ?? input.pattern ?? input.description ?? input.url ?? "";
  return target ? `${name}: ${String(target).slice(0, 120)}` : name;
}
function permissionTitle(name, input) {
  if (name === "Bash") return `Claude veut exécuter : ${input.command}`;
  if (name === "Edit") return `Claude veut modifier : ${input.file_path}`;
  if (name === "Write") return `Claude veut créer : ${input.file_path}`;
  return `Claude veut utiliser ${name}`;
}

function newSession(project, prompt, opts = {}) {
  const tmux = opts.source === "tmux";
  const term = opts.source === "terminal"; // v0.5 : claude ouvert à la main dans Terminal, hors tmux (lecture seule)
  const s = {
    id: tmux ? `tmux-${randomUUID()}` : term ? `term-${randomUUID()}` : randomUUID(),
    source: tmux ? "tmux" : term ? "terminal" : "sdk",
    ...(tmux ? { tmux: { target: opts.target || "main:2.0", ...(opts.launchedByHub ? { launchedByHub: true } : {}) } } : {}),
    ...(term ? { terminal: { pid: 1753, tty: "ttys001", app: "Terminal" } } : {}),
    projectId: project.id,
    projectPath: project.path,
    title: (opts.title || prompt).replace(/\s+/g, " ").slice(0, 80),
    status: "waiting_input",
    permissionMode: opts.permissionMode || (opts.engine === "hermes" ? "bypassPermissions" : "default"),
    model: opts.model || (opts.engine === "hermes" ? HERMES_MODELS[0].id : "claude-opus-5-5"),
    ...(opts.effort && opts.engine !== "hermes" ? { effort: opts.effort } : {}),
    ...(opts.engine === "codex" ? { engine: "codex", codexSessionId: randomUUID(), model: opts.model || "gpt-6-sol" } : {}),
    ...(opts.engine === "gemini" ? { engine: "gemini", geminiConversationId: randomUUID(), model: opts.model || "gemini-helium-high" } : {}),
    ...(opts.engine === "hermes" ? { engine: "hermes", hermesSessionId: `hs_${randomUUID().slice(0, 8)}`, context: { usedTokens: 14000, sizeTokens: 131072 } } : {}),
    createdAt: now(),
    updatedAt: now(),
    pendingRequests: [],
    lastSeq: 0,
    stats: { turns: 0, costUsd: 0 },
    _rt: { running: false, aborted: false, queue: [], allowed: new Set() },
  };
  sessions.set(s.id, s);
  messages.set(s.id, []);
  emit("session.created", { session: publicSession(s) });
  refreshProjects();
  return s;
}

// ---------- moteur de tour ----------
async function streamText(s, kind, text, fast, images) {
  // tmux : pas de message.delta (CONTRACT §7)
  if (!fast && s.source === "sdk") {
    const streamId = `${randomUUID()}:0`;
    const words = text.split(/(\s+)/);
    for (let i = 0; i < words.length; i += 4) {
      if (s._rt.aborted) break;
      emit("message.delta", { sessionId: s.id, streamId, kind, delta: words.slice(i, i + 4).join("") });
      await sleep(70);
    }
  }
  addMessage(s, { role: "assistant", kind, text: s._rt.aborted ? text.slice(0, 40) + " […]" : text, ...(images?.length ? { images } : {}) });
}

function ask(s, toolUseId, name, input, extra = {}) {
  const request = {
    requestId: randomUUID(),
    sessionId: s.id,
    kind: extra.questions ? "question" : "permission",
    toolName: name,
    toolUseId,
    input,
    title: extra.questions ? "Claude te pose une question" : permissionTitle(name, input),
    canRemember: !extra.questions,
    createdAt: now(),
    ...(extra.questions ? { questions: extra.questions } : {}),
  };
  return new Promise((resolve) => {
    pending.set(request.requestId, { request, resolve });
    emit("permission.request", { request });
    pushAttention(s, request.kind, extra.questions ? extra.questions[0]?.question : request.title);
    s._rt.asking = true; // la question fait passer en waiting_input : pas de 2e push « input »
    setStatus(s, extra.questions ? "waiting_input" : "waiting_permission");
    s._rt.asking = false;
    emit("session.updated", { session: publicSession(s) });
  });
}

/**
 * steps : { t:"text"|"think", text } | { t:"tool", name, input, result, isError?, wait? }
 *       | { t:"question", questions } | { t:"fail", error }
 */
async function runTurn(s, prompt, steps, { fast = false } = {}) {
  const rt = s._rt;
  rt.running = true;
  rt.aborted = false;
  const t0 = Date.now();
  const imgs = rt.nextImages;
  rt.nextImages = undefined;
  addMessage(s, { role: "user", kind: "text", text: prompt, ...(imgs?.length ? { images: imgs } : {}) });
  setStatus(s, "running");
  const pause = async (ms) => {
    if (fast) return;
    for (let left = ms; left > 0 && !rt.aborted; left -= 200) await sleep(Math.min(200, left));
  };
  let failed = null;

  for (const step of steps) {
    if (rt.aborted) break;
    await pause(500);
    if (step.t === "text" || step.t === "think") {
      await streamText(s, step.t === "think" ? "thinking" : "text", step.text, fast, V9 ? step.images : undefined);
    } else if (step.t === "fail") {
      failed = step.error;
      break;
    } else if (step.t === "question") {
      const toolUseId = `tu_${randomUUID().slice(0, 8)}`;
      addMessage(s, { role: "assistant", kind: "tool_use", tool: { toolUseId, name: "AskUserQuestion", input: { questions: step.questions }, summary: "AskUserQuestion" } });
      if (s.source === "tmux") {
        // tmux : question non relayée, on répond dans le terminal (CONTRACT §7)
        setStatus(s, "waiting_input");
        rt.running = false;
        return;
      }
      const d = await ask(s, toolUseId, "AskUserQuestion", { questions: step.questions }, { questions: step.questions });
      setStatus(s, "running");
      const content = d.decision === "allow" ? Object.entries(d.answers || {}).map(([q, a]) => `${q} → ${a}`).join("\n") : "L'utilisateur a refusé de répondre.";
      addMessage(s, { role: "tool", kind: "tool_result", toolResult: { toolUseId, isError: d.decision !== "allow", content, truncated: false } });
    } else if (step.t === "tool") {
      const toolUseId = `tu_${randomUUID().slice(0, 8)}`;
      const tool = { toolUseId, name: step.name, input: step.input, summary: summarize(step.name, step.input) };
      addMessage(s, { role: "assistant", kind: "tool_use", tool, ...(V9 && step.images ? { images: step.images } : {}) });
      let denied = null;
      if (ALWAYS_ASK.has(step.name) && !rt.allowed.has(step.name) && s.permissionMode !== "bypassPermissions" && s.permissionMode !== "auto" && !(s.permissionMode === "acceptEdits" && step.name !== "Bash")) {
        const d = await ask(s, toolUseId, step.name, step.input);
        if (rt.aborted) break;
        setStatus(s, "running");
        if (d.decision === "deny") denied = d.message || "Refusé depuis le hub";
        else if (d.remember) rt.allowed.add(step.name);
      }
      if (step.wait) await pause(step.wait);
      if (rt.aborted) break;
      addMessage(s, {
        role: "tool",
        kind: "tool_result",
        toolResult: denied
          ? { toolUseId, isError: true, content: `Permission refusée : ${denied}`, truncated: false }
          : { toolUseId, isError: !!step.isError, content: step.result ?? "ok", truncated: false },
        ...(V9 && !denied && step.resultImages ? { images: step.resultImages } : {}),
      });
      if (denied) {
        await pause(400);
        await streamText(s, "text", "D'accord, je n'applique pas cette action. Dis-moi comment tu veux procéder.", fast);
        break;
      }
    }
  }

  const cost = s.source === "tmux" || s.engine === "hermes" ? 0 : Math.round((0.05 + Math.random() * 0.4) * 100) / 100;
  if (s.engine === "hermes") s.context = { usedTokens: Math.min(s.context.sizeTokens, s.context.usedTokens + 9000), sizeTokens: s.context.sizeTokens };
  else if (V9) bumpUsage();
  if (s.source !== "tmux") {
    s.stats.turns += 1;
    s.stats.costUsd = Math.round((s.stats.costUsd + cost) * 100) / 100;
  }
  addMessage(s, {
    role: "system",
    kind: "result",
    result: { subtype: rt.aborted ? "interrupted" : failed ? "error_during_execution" : "success", durationMs: fast ? 42000 : Date.now() - t0, costUsd: cost, numTurns: steps.length },
  });
  rt.running = false;
  emit("session.updated", { session: publicSession(s) });
  if (failed && !rt.aborted) setStatus(s, "error", failed);
  else setStatus(s, "waiting_input");

  const next = rt.queue.shift();
  if (next) runTurn(s, next, genericSteps(next));
}

function genericSteps(prompt) {
  const steps = [];
  // v0.9 : images produites par l'agent (capture + fichier cité + image en ligne)
  if (V9 && /image|capture/i.test(prompt)) {
    return [
      { t: "tool", name: "Bash", input: { command: `screencapture -x ${MOCK_SHOT}`, description: "Capture d'écran" }, result: "", images: [{ mediaType: "image/png", path: MOCK_SHOT, name: "capture-ecran.png" }] },
      { t: "text", text: `Voici la capture : \`${MOCK_SHOT}\` et le logo \`${MOCK_LOGO}\`.`, images: [{ mediaType: "image/png", path: MOCK_SHOT, name: "capture-ecran.png" }, { mediaType: "image/png", path: MOCK_LOGO, name: "logo.png" }] },
    ];
  }
  if (/question/i.test(prompt)) {
    steps.push({ t: "question", questions: [{ question: "Quelle approche préfères-tu ?", header: "Approche", multiSelect: false, options: [{ label: "Simple", description: "Le minimum qui marche" }, { label: "Complète", description: "Avec tests et docs" }] }] });
  }
  steps.push(
    { t: "think", text: "L'utilisateur demande : " + prompt.slice(0, 80) + ". Je commence par explorer le projet." },
    { t: "text", text: `Je regarde le projet pour : « ${prompt.slice(0, 80)} ».` },
    { t: "tool", name: "Glob", input: { pattern: "src/**/*.ts" }, result: "src/index.ts\nsrc/routes.ts\nsrc/utils/log.ts" },
    { t: "tool", name: "Read", input: { file_path: "src/index.ts" }, result: "import { createServer } from './routes';\n\ncreateServer().listen(3000);\n" },
    { t: "tool", name: "Edit", input: { file_path: "src/index.ts", old_string: "createServer().listen(3000);", new_string: "const port = Number(process.env.PORT ?? 3000);\ncreateServer().listen(port);\nconsole.log(`listening on ${port}`);" }, result: "Le fichier src/index.ts a été modifié." },
    { t: "tool", name: "Bash", input: { command: "npm test", description: "Lancer les tests" }, result: "> test\n> vitest run\n\n ✓ src/routes.test.ts (4 tests) 38ms\n\n Test Files  1 passed (1)\n      Tests  4 passed (4)", wait: 1500 },
    { t: "text", text: "C'est fait :\n\n- le port est lu depuis `PORT` (3000 par défaut) ;\n- un log indique le port au démarrage ;\n- les 4 tests passent.\n\nJe commit ?" },
  );
  return steps;
}

// ---------- données de départ ----------
function seed() {
  const P = Object.fromEntries(projects.map((p) => [p.id, p]));

  const s1 = newSession(P["api-server"], "Ajoute une colonne plan (free / pro) à la table users, avec la migration et les types TypeScript.", { title: "Ajouter la colonne users.plan" });
  s1._rt.allowed.add("Edit").add("Write");
  runTurn(s1, "Ajoute une colonne plan (free / pro) à la table users, avec la migration et les types TypeScript.", [
    { t: "text", text: "Je regarde d'abord le schéma actuel et où `users` est utilisé." },
    { t: "tool", name: "Read", input: { file_path: "prisma/schema.prisma" }, result: "model User {\n  id    String @id\n  email String @unique\n}\n" },
    { t: "tool", name: "Grep", input: { pattern: "users", path: "src" }, result: "src/routes/users.ts:12\nsrc/services/billing.ts:40\n… 14 résultats" },
    { t: "tool", name: "Edit", input: { file_path: "prisma/schema.prisma", old_string: "  email String @unique\n", new_string: "  email String @unique\n  plan  Plan   @default(FREE)\n}\n\nenum Plan {\n  FREE\n  PRO\n" }, result: "ok" },
    { t: "tool", name: "Write", input: { file_path: "migrations/20261127_add_plan.sql", content: "CREATE TYPE plan AS ENUM ('FREE','PRO');\nALTER TABLE users ADD COLUMN plan plan NOT NULL DEFAULT 'FREE';\n" }, result: "ok" },
    { t: "text", text: "Le schéma et la migration sont prêts. Je lance la migration sur la base locale pour vérifier." },
    { t: "tool", name: "Bash", input: { command: "npm run migrate", description: "Appliquer la migration" }, result: "Applying migration 20261127_add_plan… done (84 ms)" },
    { t: "text", text: "Migration appliquée sur la base locale. La colonne `plan` existe avec `FREE` par défaut." },
  ], { fast: true });

  const s2 = newSession(P["agenthub"], "Écris le serveur WebSocket décrit dans docs/API.md §5.", { title: "Serveur WebSocket" });
  s2._rt.allowed.add("Edit").add("Write").add("Bash");
  runTurn(s2, "Écris le serveur WebSocket décrit dans docs/API.md §5.", [
    { t: "tool", name: "Read", input: { file_path: "docs/API.md" }, result: "# agenthub — Contrat d'API…" },
    { t: "tool", name: "Write", input: { file_path: "server/src/ws.ts", content: "export function attachWs() {\n  // …\n}\n".repeat(20) }, result: "ok" },
    { t: "tool", name: "Edit", input: { file_path: "server/src/index.ts", old_string: "app.listen(8787);", new_string: "const server = app.listen(8787);\nattachWs(server);" }, result: "ok" },
    { t: "tool", name: "Bash", input: { command: "npm run dev" }, result: "listening on :8787" },
    { t: "text", text: "Le serveur tourne sur `:8787` et diffuse `hello`, `message` et `session.status`. Je lance les tests ?" },
  ], { fast: true });

  const s3 = newSession(P["mobile-app"], "Découpe l'écran Profil en petits composants, sans changer le rendu.", { title: "Refacto de l'écran Profil" });
  s3._rt.allowed.add("Edit").add("Write").add("Bash");
  runTurn(s3, "Découpe l'écran Profil en petits composants, sans changer le rendu.", [
    { t: "tool", name: "Read", input: { file_path: "src/screens/Profile.tsx" }, result: "export function Profile() { /* 412 lignes */ }" },
    { t: "text", text: "Je sépare l'en-tête, les statistiques et la liste des réglages en trois composants." },
    { t: "tool", name: "Write", input: { file_path: "src/screens/profile/ProfileHeader.tsx", content: "export function ProfileHeader() {}\n".repeat(8) }, result: "ok" },
    { t: "tool", name: "Bash", input: { command: "npm run test -- --watch=false" }, result: "Tests: 52 passed", wait: 90000 },
    { t: "text", text: "Les trois composants sont extraits et les 52 tests passent." },
  ], { fast: false });

  const s4 = newSession(P["scraper"], "Ajoute un retry exponentiel sur les requêtes HTTP.", { title: "Retry exponentiel" });
  runTurn(s4, "Ajoute un retry exponentiel sur les requêtes HTTP.", [
    { t: "tool", name: "Read", input: { file_path: "scraper/http.py" }, result: "def get(url):\n    return requests.get(url, timeout=10)\n" },
    { t: "question", questions: [
      { question: "Combien d'essais maximum avant d'abandonner ?", header: "Essais", multiSelect: false, options: [{ label: "3", description: "Rapide à échouer" }, { label: "5", description: "Plus tolérant aux coupures" }] },
      { question: "Sur quelles erreurs réessayer ?", header: "Erreurs", multiSelect: true, options: [{ label: "Timeout", description: "Pas de réponse à temps" }, { label: "5xx", description: "Erreurs serveur" }, { label: "429", description: "Trop de requêtes" }] },
    ] },
    { t: "text", text: "Compris, j'implémente ça." },
  ], { fast: true });

  const s5 = newSession(P["landing-v2"], "Le build Vercel casse depuis ce matin, trouve pourquoi.", { title: "Corriger le build Vercel" });
  s5._rt.allowed.add("Bash");
  runTurn(s5, "Le build Vercel casse depuis ce matin, trouve pourquoi.", [
    { t: "tool", name: "Bash", input: { command: "npm run build" }, isError: true, result: "Type error: Property 'image' does not exist on type 'Post'.\n  src/app/blog/[slug]/page.tsx:42" },
    { t: "fail", error: "Le processus Claude Code s'est arrêté (exit 1)." },
  ], { fast: true });

  const s6 = newSession(P["docs-site"], "Mets à jour le README avec les nouvelles commandes.", { title: "Mettre à jour le README" });
  s6._rt.allowed.add("Edit");
  runTurn(s6, "Mets à jour le README avec les nouvelles commandes.", [
    { t: "tool", name: "Edit", input: { file_path: "README.md", old_string: "npm start", new_string: "npm run dev\nnpm run build\nnpm run deploy" }, result: "ok" },
    { t: "text", text: "README mis à jour : installation, commandes de dev et déploiement." },
  ], { fast: true }).then(() => setStatus(s6, "done"));

  const old = newSession(P["scraper"], "Première version du scraper.", { title: "Première version du scraper (ancienne)" });
  old._rt.allowed.add("Write");
  runTurn(old, "Première version du scraper.", [
    { t: "tool", name: "Write", input: { file_path: "scraper/main.py", content: "print('hello')\n" }, result: "ok" },
    { t: "text", text: "Version initiale en place." },
  ], { fast: true }).then(() => {
    setStatus(old, "done");
    old.updatedAt = new Date(Date.now() - 10 * 86400000).toISOString();
  });

  const t1 = newSession({ ...P["agenthub"], id: "agenthub" }, "Relis le README et propose des améliorations.", { source: "tmux", target: "main:2.0", title: "Relecture du README (terminal)" });
  t1._rt.allowed.add("Edit");
  runTurn(t1, "Relis le README et propose des améliorations.", [
    { t: "tool", name: "Read", input: { file_path: "README.md" }, result: "# agenthub\n…" },
    { t: "text", text: "Trois pistes : une section d'installation, un schéma Mac ↔ PC et la liste des variables d'environnement. Je les ajoute ?" },
  ], { fast: true });

  // session ouverte mais sans activité depuis 2 jours → « Au repos » dans le hub
  const idle = newSession(P["scraper"], "Regarde si le site cible a changé de structure.", { title: "Ancienne piste scraper" });
  runTurn(idle, "Regarde si le site cible a changé de structure.", [{ t: "text", text: "Rien n'a changé depuis la dernière fois." }], { fast: true }).then(() => {
    idle.updatedAt = new Date(Date.now() - 2 * 86400000).toISOString();
    emit("session.updated", { session: publicSession(idle) });
  });

  // v0.5 : claude lancé à la main dans un onglet Terminal (hors tmux) → visible, lecture seule
  const tm = newSession(P["mobile-app"], "Explique la navigation de l'app.", { source: "terminal", title: "Navigation de l'app (Terminal)" });
  runTurn(tm, "Explique la navigation de l'app.", [
    { t: "tool", name: "Read", input: { file_path: "src/navigation.tsx" }, result: "export const Stack = …" },
    { t: "text", text: "L'app utilise une pile principale et trois onglets ; les écrans de détail sont poussés sur la pile." },
  ], { fast: true });
}

// ---------- HTTP ----------
function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}
function fail(res, status, code, message) {
  send(res, status, { error: { code, message } });
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const raw = (await readBody(req)).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Max-Age", "600");
  if (req.headers["access-control-request-private-network"] === "true") res.setHeader("Access-Control-Allow-Private-Network", "true");
  if (req.method === "OPTIONS") return send(res, 204);

  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;
  const m = (re) => path.match(re);

  if (req.method === "GET" && path === "/api/health") return send(res, 200, { ok: true, version: SERVER_VERSION, contractVersion: CONTRACT_VERSION, serverTime: now(), ...HOST_INFO });
  // v0.9 : GET /api/files accepte aussi ?token= (pour <img src>)
  const fileReq = V9 && req.method === "GET" && path === "/api/files";
  if (req.headers.authorization !== `Bearer ${TOKEN}` && !(fileReq && url.searchParams.get("token") === TOKEN))
    return fail(res, 401, "unauthorized", "Token absent ou invalide");
  if (fileReq) {
    const p = url.searchParams.get("path") || "";
    if (!/\.(png|jpe?g|gif|webp|heic|svg)$/i.test(p)) return fail(res, 415, "unsupported_media", "Pas une image");
    if (/introuvable|missing/i.test(p)) return fail(res, 404, "not_found", "Fichier absent");
    const { readFile } = await import("node:fs/promises");
    res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, max-age=86400", "Content-Security-Policy": "default-src 'none'" });
    return res.end(await readFile(MOCK_IMAGE));
  }

  try {
    if (req.method === "GET" && path === "/api/projects") return send(res, 200, { projects });

    if (V9 && req.method === "GET" && path === "/api/engines") return send(res, 200, { engines: engines().filter((e) => !ENGINES || ENGINES.includes(e.id)).sort((a, b) => (ENGINES ? ENGINES.indexOf(a.id) - ENGINES.indexOf(b.id) : 0)) });
    if (V11 && path.startsWith("/api/lmstudio/models")) {
      if (req.method === "GET" && path === "/api/lmstudio/models") return send(res, 200, localModels());
      const body = (await readJson(req)) || {};
      const m = [...HERMES_MODELS, EMBED].find((x) => x.id === body.model);
      if (path.endsWith("/unload") && req.method === "POST") {
        if (!m || !m.loaded) return fail(res, 404, "not_found", "Modèle non chargé");
        if (localModels().models.find((x) => x.id === m.id).busy && !body.force) return fail(res, 409, "conflict", "Une session Hermes travaille sur ce modèle");
        m.loaded = false;
        delete m.cache;
        const state = localModels();
        emit("lmstudio.updated", state);
        return send(res, 200, { ok: true, unloaded: [`${m.id}:1`], state });
      }
      if (path.endsWith("/load") && req.method === "POST") {
        if (!m) return fail(res, 400, "bad_request", "Modèle inconnu");
        if (m.loaded) return fail(res, 409, "conflict", "Déjà chargé");
        await sleep(1500);
        m.loaded = true;
        if (V13) m.contextLength = Number(body.contextLength) >= 2048 ? Math.min(Number(body.contextLength), m.maxContextLength ?? 262144) : m.maxContextLength ?? 262144;
        const state = localModels();
        emit("lmstudio.updated", state);
        return send(res, 200, { ok: true, state, ...(V13 ? { contextLength: m.contextLength } : {}) });
      }
    }
    if (V9 && req.method === "POST" && path === "/api/engines/hermes/warmup") {
      const body = (await readJson(req)) || {};
      const m = HERMES_MODELS.find((x) => x.id === (body.model || HERMES_MODELS[0].id));
      if (!m) return fail(res, 400, "bad_request", "Modèle inconnu");
      const started = !m.cache;
      if (started) {
        m.cache = "warming";
        setTimeout(() => (m.cache = "warm"), 3000);
      }
      return send(res, 202, { ok: true, model: m.id, started });
    }
    if (V9 && req.method === "GET" && path === "/api/usage") {
      if (url.searchParams.get("refresh") === "1") usage.fetchedAt = now();
      return send(res, 200, { usage });
    }

    if (V8 && path.startsWith("/api/push/")) {
      if (req.method === "GET" && path === "/api/push/vapid") return send(res, 200, { publicKey: webpush?._publicKey ?? "BMockPublicKeyNotUsable" });
      const body = await readJson(req);
      if (!body) return fail(res, 400, "bad_request", "JSON invalide");
      if (path === "/api/push/subscriptions" && req.method === "POST") {
        const sub = body.subscription;
        if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth || !body.deviceId) return fail(res, 400, "bad_request", "Abonnement invalide");
        for (const [ep, x] of pushSubs) if (x.deviceId === body.deviceId && ep !== sub.endpoint) pushSubs.delete(ep);
        pushSubs.set(sub.endpoint, { subscription: sub, deviceId: String(body.deviceId), label: body.label });
        return send(res, 201, { ok: true });
      }
      if (path === "/api/push/subscriptions" && req.method === "DELETE") {
        pushSubs.delete(String(body.endpoint));
        return send(res, 200, { ok: true });
      }
      if (path === "/api/push/test" && req.method === "POST") {
        const sub = pushSubs.get(String(body.endpoint));
        if (!sub) return fail(res, 404, "not_found", "Abonnement inconnu");
        try {
          await sendPush(sub, { v: 1, kind: "test", sessionId: "", title: "agenthub", body: "Les notifications marchent", url: "/", ts: now() });
        } catch (e) {
          return fail(res, 502, "internal", `Service push : ${e.statusCode || ""} ${e.body || e.message}`.trim());
        }
        return send(res, 200, { ok: true });
      }
    }
    if (V8 && req.method === "GET" && path === "/api/_mock/push")
      return send(res, 200, { subscriptions: [...pushSubs.values()].map((x) => ({ deviceId: x.deviceId, label: x.label, endpoint: x.subscription.endpoint })), sent: pushLog, presence: [...presence.values()] });
    // v0.6 : conversations Claude Code passées d'un projet
    const convMatch = V6 && path.match(/^\/api\/projects\/([^/]+)\/conversations$/);
    if (convMatch && req.method === "GET") {
      const p = projects.find((x) => x.id === convMatch[1]);
      if (!p) return fail(res, 404, "not_found", "Projet inconnu");
      const limit = Math.min(Number(url.searchParams.get("limit") || 20), 100);
      return send(res, 200, { conversations: (conversations.get(p.id) ?? []).slice(0, limit) });
    }

    if (req.method === "GET" && path === "/api/system") {
      const r = (a, b) => Math.round(a + Math.random() * (b - a));
      return send(res, 200, {
        hostname: "mac-mock.local",
        uptimeSec: 86400 * 3 + 3600,
        ts: now(),
        cpu: { model: "Apple M3 Pro", cores: 12, usagePercent: r(8, 60), loadAvg: [2.1, 2.4, 2.2] },
        memory: { totalBytes: 36 * 2 ** 30, usedBytes: r(14, 28) * 2 ** 30, usagePercent: r(40, 78) },
        gpu: { name: "Apple M3 Pro (18 cœurs GPU)", usagePercent: r(0, 30) },
        ports: [
          { port: 3000, address: "0.0.0.0", pid: 4242, process: "node", command: "node server.js", cwd: home("Desktop/api-server"), projectId: "api-server", url: "http://100.64.0.2:3000" },
          { port: 5173, address: "127.0.0.1", pid: 4300, process: "node", command: "vite", cwd: home("Desktop/landing-v2"), projectId: "landing-v2" },
        ],
      });
    }

    if (req.method === "GET" && path === "/api/sessions") {
      let list = [...sessions.values()];
      const st = url.searchParams.get("status");
      if (st) {
        const set = new Set(st.split(","));
        list = list.filter((s) => set.has(s.status));
      }
      const pid = url.searchParams.get("projectId");
      if (pid) list = list.filter((s) => s.projectId === pid);
      const src = url.searchParams.get("source");
      if (src) list = list.filter((s) => s.source === src);
      // v0.3 : les « done » de plus de 7 jours sont masquées sauf ?all=1
      if (url.searchParams.get("all") !== "1") {
        const limit = Date.now() - 7 * 86400000;
        list = list.filter((s) => s.status !== "done" || Date.parse(s.updatedAt) >= limit);
      }
      list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return send(res, 200, { sessions: list.map(publicSession) });
    }

    if (req.method === "POST" && path === "/api/sessions") {
      const body = await readJson(req);
      if (!body) return fail(res, 400, "bad_request", "JSON invalide");
      const prompt = String(body.prompt ?? "").trim();
      if (body.engine === "hermes") {
        if (!V9) return fail(res, 400, "bad_request", "engine inconnu");
        if (body.runIn && body.runIn !== "sdk") return fail(res, 501, "not_supported", "Hermes tourne seulement dans le hub");
        if (body.resumeFrom) return fail(res, 400, "bad_request", "resumeFrom non accepté pour Hermes");
        if (body.model && !HERMES_MODELS.some((m) => m.id === body.model)) return fail(res, 400, "bad_request", "Modèle LM Studio inconnu");
        if (body.permissionMode === "plan") return fail(res, 400, "bad_request", "Pas de mode plan pour Hermes");
      }
      if (["gemini", "codex"].includes(body.engine) && body.runIn !== "terminal") return fail(res, 501, "not_supported", "Gemini et Codex tournent seulement dans un terminal");
      // v0.5 : resumeFrom rend le prompt optionnel
      let from = null;
      if (body.resumeFrom !== undefined) {
        if (body.runIn !== "terminal" && !V15) return fail(res, 400, "bad_request", "resumeFrom demande runIn \"terminal\""); // v0.15 : aussi dans le hub
        const cid = V6 && String(body.resumeFrom).startsWith("claude:") ? String(body.resumeFrom).slice(7) : null;
        // v0.6 : conversation Claude Code jamais vue par le hub (transcript seul)
        if (cid) {
          const c = [...conversations.values()].flat().find((x) => x.claudeSessionId === cid);
          if (!c) return fail(res, 404, "not_found", "Conversation inconnue");
          from = { id: null, title: c.title, status: "done", _rt: {} };
        } else {
          from = sessions.get(body.resumeFrom);
          if (!from) return fail(res, 404, "not_found", "Session à reprendre inconnue");
          if (from.status !== "done" || from._rt.resumedBy) return fail(res, 409, "conflict", "La session n'est pas terminée ou est déjà ouverte ailleurs");
        }
      }
      // v0.6 : runIn "terminal" sans prompt = claude interactif ouvert dans le dossier
      const bare = V6 && body.runIn === "terminal" && !prompt && !from;
      if (!prompt && !from && !bare) return fail(res, 400, "bad_request", "Le prompt est vide");
      const project = projects.find((p) => body.projectPath === p.path || String(body.projectPath || "").startsWith(p.path + SEP));
      if (!project) return fail(res, 403, "project_not_allowed", "Ce dossier n'est pas un projet configuré");
      const inTerminal = body.runIn === "terminal";
      const opts = inTerminal
        ? { ...body, source: "tmux", launchedByHub: true, target: `hub-${project.id}-${randomUUID().slice(0, 4)}:0.0`, title: body.title || (from ? from.title : prompt || `Claude · ${project.name}`) }
        : body;
      const s = newSession(project, prompt || (from ? from.title : ""), opts);
      if (from) {
        // même conversation Claude : on recopie l'historique dans la nouvelle Session hub
        from._rt.resumedBy = s.id;
        for (const msg of from.id ? messages.get(from.id) : []) addMessage(s, { role: msg.role, kind: msg.kind, text: msg.text, tool: msg.tool, toolResult: msg.toolResult, result: msg.result });
        addMessage(s, { role: "system", kind: "system", text: inTerminal ? `Reprise dans un terminal sur le ${HOST}` : "Conversation reprise dans le hub" });
      }
      if (prompt) runTurn(s, prompt, genericSteps(prompt));
      return send(res, 201, { session: publicSession(s) });
    }

    // v0.5 : montrer la session sur le Mac (fenêtre Terminal)
    // v0.7 : écran texte et touches d'une session tmux
    const screenMatch = V7 && m(/^\/api\/sessions\/([^/]+)\/(screen|keys)$/);
    if (screenMatch) {
      const s = sessions.get(screenMatch[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      if (s.source !== "tmux") return fail(res, 501, "not_supported", "Pas de terminal pour cette session");
      if (screenMatch[2] === "keys" && req.method === "POST") {
        const body = await readJson(req);
        const keys = body?.keys;
        if (!Array.isArray(keys) || !keys.length || keys.some((k) => !(TMUX_KEYS.has(k) || (typeof k === "string" && k.length === 1))))
          return fail(res, 400, "bad_request", "Touches invalides");
        s._rt.keys = [...(s._rt.keys ?? []), ...keys].slice(-8);
        return send(res, 200, { ok: true });
      }
      if (screenMatch[2] === "screen" && req.method === "GET") {
        const lines = ["╭─────────────────────────────────────────╮", "│ ✻ Claude Code (mock)                    │", `│   ${s.projectPath.padEnd(38).slice(0, 38)}│`, "╰─────────────────────────────────────────╯", ""];
        for (const msg of messages.get(s.id).slice(-12)) {
          if (msg.kind === "text") lines.push(`${msg.role === "user" ? ">" : "⏺"} ${msg.text}`, "");
          else if (msg.kind === "tool_use") lines.push(`⏺ ${msg.tool?.summary ?? ""}`);
        }
        lines.push("────────────────────────────────────────────", `> ${s._rt.keys?.length ? "touches reçues : " + s._rt.keys.join(" ") : ""}`, "  ? for shortcuts");
        return send(res, 200, { text: lines.join("\n"), cols: 120, rows: 40, ts: now() });
      }
    }

    const termMatch = m(/^\/api\/sessions\/([^/]+)\/terminal$/);
    if (termMatch && req.method === "POST") {
      const s = sessions.get(termMatch[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      if (s.source === "sdk") return fail(res, 501, "not_supported", "Session sans terminal : la reprendre avec runIn \"terminal\"");
      return send(res, 200, { ok: true });
    }

    let mm;
    if ((mm = m(/^\/api\/sessions\/([^/]+)$/))) {
      const s = sessions.get(mm[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      if (req.method === "GET") return send(res, 200, { session: publicSession(s) });
      if (req.method === "PATCH") {
        const body = await readJson(req);
        if (!body || (body.permissionMode === undefined && body.title === undefined && body.model === undefined && body.effort === undefined))
          return fail(res, 400, "bad_request", "Rien à modifier");
        // v0.9 : modèle / effort
        if (V9 && (body.model !== undefined || body.effort !== undefined)) {
          if (s.source === "terminal") return fail(res, 501, "not_supported", "Session Terminal : lecture seule");
          if (body.effort !== undefined && s.engine === "hermes") return fail(res, 501, "not_supported", "Pas d'effort pour Hermes");
          if (body.effort !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(body.effort)) return fail(res, 400, "bad_request", "Effort invalide");
          if (s.source === "tmux" && s.status === "running") return fail(res, 409, "conflict", "Entre deux tours seulement");
          if (body.model !== undefined) {
            s.model = body.model;
            addMessage(s, { role: "system", kind: "system", text: `Modèle : ${body.model}` });
          }
          if (body.effort !== undefined) {
            s.effort = body.effort;
            addMessage(s, { role: "system", kind: "system", text: `Effort : ${body.effort}` });
          }
        }
        if (body.permissionMode !== undefined) {
          if (!["default", "acceptEdits", "plan", "bypassPermissions", "auto"].includes(body.permissionMode)) return fail(res, 400, "bad_request", "Mode invalide");
          if (s.source === "tmux") return fail(res, 501, "not_supported", "Le mode se change dans le terminal (Maj+Tab)");
        }
        if (s.source === "terminal") return fail(res, 501, "not_supported", "Session Terminal : lecture seule");
        if (body.title !== undefined && !String(body.title).trim()) return fail(res, 400, "bad_request", "Titre vide");
        if (body.title !== undefined) s.title = String(body.title).trim().slice(0, 80);
        if (body.permissionMode !== undefined && body.permissionMode !== s.permissionMode) {
          s.permissionMode = body.permissionMode;
          addMessage(s, { role: "system", kind: "system", text: `Mode de permission : ${body.permissionMode}` });
        }
        emit("session.updated", { session: publicSession(s) });
        return send(res, 200, { session: publicSession(s) });
      }
      if (req.method === "DELETE") {
        if (s.source === "terminal" || (s.source === "tmux" && !s.tmux?.launchedByHub && !V7))
          return fail(res, 501, "not_supported", "On ne ferme pas une session lancée à la main dans le terminal");
        s._rt.aborted = true;
        for (const [id, p] of pending) if (p.request.sessionId === s.id) { pending.delete(id); p.resolve({ decision: "deny" }); emit("permission.resolved", { sessionId: s.id, requestId: id, decision: "deny", by: "interrupt" }); }
        setStatus(s, "done");
        return send(res, 200, { ok: true, session: publicSession(s) });
      }
    }

    if ((mm = m(/^\/api\/sessions\/([^/]+)\/messages$/))) {
      const s = sessions.get(mm[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      if (req.method === "GET") {
        const after = Number(url.searchParams.get("after") || 0);
        const limit = Math.min(Number(url.searchParams.get("limit") || 500), 2000);
        const all = messages.get(s.id).filter((x) => x.seq > after);
        return send(res, 200, { messages: all.slice(0, limit), lastSeq: s.lastSeq, hasMore: all.length > limit });
      }
      if (req.method === "POST") {
        const body = await readJson(req);
        if (!body || !body.text || !String(body.text).trim()) return fail(res, 400, "bad_request", "Le texte est vide");
        if (s.source === "terminal") return fail(res, 501, "not_supported", "Session Terminal : lecture seule");
        if (s._rt.resumedBy) return fail(res, 409, "conflict", "Session reprise dans un terminal : écris dans la nouvelle session");
        // v0.7 : images jointes
        if (body.images !== undefined) {
          if (!V7) return fail(res, 400, "bad_request", "images non supporté (v0.7)");
          if (!Array.isArray(body.images) || body.images.length > 5) return fail(res, 400, "bad_request", "5 images maximum");
          if (body.images.some((im) => !/^image\/(png|jpeg|webp)$/.test(im?.mediaType) || typeof im.data !== "string")) return fail(res, 400, "bad_request", "Image invalide");
          if (body.images.some((im) => im.data.length * 0.75 > 5 * 1024 * 1024)) return fail(res, 413, "bad_request", "Image trop lourde (5 Mo max)");
          s._rt.nextImages = body.images.map((im, i) => ({ mediaType: im.mediaType, path: `~/.agent-hub/uploads/mock-${i}.png` }));
        }
        if (s.source === "tmux" && s.status === "waiting_permission") return fail(res, 409, "conflict", "Un dialogue est ouvert dans le terminal : réponds d'abord à la demande");
        if (s.source === "tmux" && s.status === "done") return fail(res, 409, "conflict", "La session est terminée : relance claude dans le terminal");
        if (s._rt.running) {
          s._rt.queue.push(body.text);
          return send(res, 202, { accepted: true, queued: true });
        }
        runTurn(s, body.text, genericSteps(body.text));
        return send(res, 202, { accepted: true, queued: false });
      }
    }

    if ((mm = m(/^\/api\/sessions\/([^/]+)\/permissions\/([^/]+)$/)) && req.method === "POST") {
      const s = sessions.get(mm[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      const p = pending.get(mm[2]);
      if (!p) return fail(res, 404, "not_found", "Demande inconnue ou déjà tranchée");
      const body = await readJson(req);
      if (!body || (body.decision !== "allow" && body.decision !== "deny")) return fail(res, 400, "bad_request", "decision doit valoir allow ou deny");
      pending.delete(mm[2]);
      emit("permission.resolved", { sessionId: s.id, requestId: mm[2], decision: body.decision, by: "hub" });
      if (body.decision === "deny" && body.interrupt) {
        s._rt.aborted = true;
      }
      p.resolve(body);
      return send(res, 200, { ok: true, request: p.request, decision: body.decision });
    }

    // v0.17 : « Continuer avec… »
    if (Number(CONTRACT_VERSION.split(".")[1]) >= 17 && (mm = m(/^\/api\/sessions\/([^/]+)\/handoff$/)) && req.method === "POST") {
      const s = sessions.get(mm[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      const body = await readJson(req);
      if (!["claude", "gemini", "codex"].includes(body?.engine) || body.engine === (s.engine ?? "claude")) return fail(res, 400, "bad_request", "engine invalide");
      if (s.status === "running" || s.status === "waiting_permission") return fail(res, 409, "conflict", "L'agent travaille encore");
      const project = projects.find((p) => p.id === s.projectId);
      const next = newSession(project, `Tu reprends un travail (mock). ${body.prompt ?? ""}`.trim(), { engine: body.engine, source: "tmux", launchedByHub: true, target: `hub-${project.id}-${randomUUID().slice(0, 4)}:0.0`, title: `Suite · ${s.title}`, permissionMode: "auto" });
      return send(res, 201, { session: publicSession(next) });
    }

    if ((mm = m(/^\/api\/sessions\/([^/]+)\/interrupt$/)) && req.method === "POST") {
      const s = sessions.get(mm[1]);
      if (!s) return fail(res, 404, "not_found", "Session inconnue");
      if (s.source === "terminal") return fail(res, 501, "not_supported", "Session Terminal : lecture seule");
      if (s._rt.running) {
        s._rt.aborted = true;
        for (const [id, p] of pending) if (p.request.sessionId === s.id) { pending.delete(id); emit("permission.resolved", { sessionId: s.id, requestId: id, decision: "deny", by: "interrupt" }); p.resolve({ decision: "deny" }); }
      }
      return send(res, 202, { ok: true });
    }

    // ---------- v0.4 : écran & lancement ----------
    if (req.method === "GET" && path === "/api/screen/displays") {
      return send(res, 200, {
        displays: [
          { id: 1, name: "Écran intégré", main: true, x: 0, y: 0, width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, scale: 2 },
          { id: 2, name: "S34C65xU", main: false, x: 1512, y: 0, width: 3440, height: 1440, pixelWidth: 3440, pixelHeight: 1440, scale: 1 },
        ],
      });
    }
    if (req.method === "GET" && path === "/api/screen/windows") {
      return send(res, 200, {
        windows: [
          { id: 101, app: "Terminal", pid: 501, title: "claude — agenthub", bounds: { x: 40, y: 60, width: 900, height: 600 }, displayId: 1 },
          { id: 102, app: "Google Chrome", pid: 612, title: "localhost:5173", bounds: { x: 1600, y: 40, width: 1400, height: 900 }, displayId: 2 },
          { id: 103, app: "Visual Studio Code", pid: 700, title: "", bounds: { x: 200, y: 100, width: 1200, height: 800 }, displayId: 1 },
        ],
      });
    }
    if (req.method === "GET" && path === "/api/screen/shot") {
      const win = url.searchParams.get("window");
      const disp = url.searchParams.get("display") || "1";
      if (win && !["101", "102", "103"].includes(win)) return fail(res, 404, "not_found", "Fenêtre inconnue");
      if (!win && !["1", "2"].includes(disp)) return fail(res, 404, "not_found", "Écran inconnu");
      const label = win ? `Fenêtre ${win}` : `Écran ${disp}`;
      const t = new Date().toLocaleTimeString("fr-FR");
      // le vrai serveur renvoie un JPEG ; un SVG suffit pour développer l'interface
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
      return res.end(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000"><rect width="1600" height="1000" fill="#1d2330"/><rect x="60" y="60" width="900" height="560" rx="12" fill="#2a3142"/><rect x="1000" y="120" width="540" height="760" rx="12" fill="#262c3a"/><text x="800" y="940" fill="#c9cace" font-family="sans-serif" font-size="44" text-anchor="middle">Mock — ${label} — ${t}</text></svg>`,
      );
    }
    if (req.method === "GET" && path === "/api/apps") {
      const names = ["Calendrier", "Finder", "Google Chrome", "Notes", "Réglages Système", "Safari", "Terminal", "Visual Studio Code", "RustDesk", "Docker"];
      return send(res, 200, { apps: names.map((n) => ({ name: n, path: `/Applications/${n}.app`, running: ["Finder", "Terminal", "Google Chrome", "Visual Studio Code"].includes(n) })) });
    }
    if (req.method === "POST" && path === "/api/open") {
      const body = await readJson(req);
      const keys = body ? ["url", "app", "path"].filter((k) => body[k] !== undefined) : [];
      if (keys.length !== 1 && !(body?.path && body?.app && keys.length === 2)) return fail(res, 400, "bad_request", "Un seul champ parmi url, app, path");
      if (body.url !== undefined && !/^https?:\/\//.test(body.url)) return fail(res, 400, "bad_request", "Seuls http:// et https:// sont acceptés");
      if (body.path !== undefined && !projects.some((p) => body.path === p.path || body.path.startsWith(p.path + "/")))
        return fail(res, 403, "project_not_allowed", "Chemin hors des projets configurés");
      console.log("[mock] open", JSON.stringify(body));
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && path === "/api/transcribe") {
      const buf = await readBody(req);
      if (buf.length > 25 * 2 ** 20) return fail(res, 413, "payload_too_large", "Audio > 25 Mo");
      await sleep(800);
      return send(res, 200, { text: "Ceci est une transcription factice depuis le mock.", language: "fr", durationMs: 3000, processingMs: 800, model: "mock" });
    }

    return fail(res, 404, "not_found", `Route inconnue : ${req.method} ${path}`);
  } catch (e) {
    console.error(e);
    return fail(res, 500, "internal", String(e?.message || e));
  }
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== "/ws" || url.searchParams.get("token") !== TOKEN) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({ type: "hello", eventId: ++eventId, ts: now(), data: { contractVersion: CONTRACT_VERSION, serverVersion: SERVER_VERSION, serverStartedAt: startedAt, ...HOST_INFO } }));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong", eventId: ++eventId, ts: now(), data: {} }));
        if (V8 && msg.type === "presence" && msg.deviceId) presence.set(ws, { deviceId: String(msg.deviceId), visible: !!msg.visible, sessionId: msg.sessionId });
      } catch {}
    });
    ws.on("close", () => {
      clients.delete(ws);
      presence.delete(ws);
    });
  });
});

seed();
server.listen(PORT, () => console.log(`[mock] agent-hub contrat v${CONTRACT_VERSION} sur http://localhost:${PORT} (token "${TOKEN}")`));
