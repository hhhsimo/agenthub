import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import { env, SERVER_ROOT } from "./config.js";
import { addClient, sendTo } from "./bus.js";
import { isAllowedAddress, localAddresses } from "./net.js";
import { IS_WIN } from "./platform.js";
import { isHubPath, registerHubStatic } from "./hubStatic.js";
import { saveImages } from "./uploads.js";
import { getProject, listProjectBasesFresh } from "./projects.js";
import { listConversations } from "./conversations.js";
import { getMessages } from "./store.js";
import {
  assertNotOpenElsewhere,
  createSession,
  initSessions,
  listSessions,
  refreshProjectIds,
  requireDriver,
  requireSession,
  patchSession,
  shutdownSessions,
  type CreateSessionBody,
  type PatchSessionBody,
} from "./sessions/manager.js";
import { showOnHost } from "./tmux/show.js";
import { TmuxSession } from "./tmux/tmuxSession.js";
import { startTerminalWatcher } from "./tmux/terminals.js";
import { writeHooksSettingsFile } from "./tmux/launch.js";
import type { DecisionBody } from "./sessions/sdkSession.js";
import { startCliMonitor } from "./cli/monitor.js";
import { handoff, type HandoffBody } from "./handoff.js";
import { startKeepAwake } from "./keepAwake.js";
import { SCREEN_SUPPORTED } from "./screen.js";
import { transcribeInstalled } from "./transcribe.js";
import { ApiError, CONTRACT_VERSION, type HostInfo, type Project } from "./types.js";
import { registerExtraRoutes } from "./routes.js";
import { monitorRunning, startTmuxMonitor, stopTmuxMonitor } from "./tmux/monitor.js";
import { stopWhisperServer } from "./whisperServer.js";
import { addSubscription, removeSubscription, sendTest, setPresence, startPush, vapidPublicKey } from "./push.js";
import { getUsage, startUsageWatch } from "./usage.js";
import { hermesEngine, listEngines, startHermesAutoWarm, warmupHermes } from "./hermes/engines.js";
import { resolveProjectPath } from "./projects.js";
import os from "node:os";
import { readImageFile, videoFile, videoPoster } from "./agentImages.js";
import { isWidgetPath, widgetAllowed, widgetSummary } from "./widget.js";
import { loadModel, localModels, startLmStudioWatch, unloadModel } from "./lmstudio.js";
import { tr, useLanguageOf } from "./i18n.js";

const SERVER_VERSION = "0.1.0";
const startedAt = new Date().toISOString();
const hostInfo = (): HostInfo => ({
  platform: process.platform as HostInfo["platform"],
  features: { terminal: monitorRunning(), screen: SCREEN_SUPPORTED, transcribe: transcribeInstalled() },
});

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? "info",
    // Le token peut être passé en ?token= (WebSocket, /api/files) : jamais dans les logs.
    serializers: {
      req: (req: { method: string; url: string; ip?: string }) => ({ method: req.method, url: req.url.replace(/([?&]token=)[^&]*/g, "$1***"), remoteAddress: req.ip }),
    },
  },
  bodyLimit: 1024 * 1024,
});

/* ---------- réseau : seulement LAN privé / Tailscale / loopback ---------- */
app.server.on("connection", (socket) => {
  if (!isAllowedAddress(socket.remoteAddress)) {
    app.log.warn(tr`Connexion refusée depuis ${socket.remoteAddress}`);
    socket.destroy();
  }
});

/* ---------- auth ---------- */
const tokenBuf = Buffer.from(env.token);
function tokenOk(t: string | undefined): boolean {
  if (!t) return false;
  const b = Buffer.from(t);
  return b.length === tokenBuf.length && timingSafeEqual(b, tokenBuf);
}

function requestToken(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7).trim();
  const q = (req.query as Record<string, string> | undefined)?.token;
  // WebSocket ; v0.9 : /api/files accepte ?token= pour pouvoir servir directement un <img src>.
  return req.url.startsWith("/ws") || req.url.startsWith("/api/files?") ? q : undefined;
}

/* ---------- CORS (le hub est une PWA servie depuis une autre origine) ---------- */
// Enregistré avant l'auth : les en-têtes sont présents sur toutes les réponses, erreurs comprises,
// et le preflight OPTIONS répond 204 sans token (il n'envoie jamais Authorization).
app.addHook("onRequest", async (req, reply) => {
  reply.header("Access-Control-Allow-Origin", "*");
  reply.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
  reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  reply.header("Access-Control-Max-Age", "600");
  if (req.method === "OPTIONS") {
    if (req.headers["access-control-request-private-network"] === "true") {
      reply.header("Access-Control-Allow-Private-Network", "true");
    }
    return reply.code(204).send();
  }
});

app.addHook("onRequest", async (req, reply) => {
  if (req.url === "/api/health" || req.url.startsWith("/api/health?")) return;
  if (isHubPath(req.url)) return; // fichiers du hub (publics) ; l'API et le WebSocket restent protégés
  if (isWidgetPath(req.method, req.url) && widgetAllowed(req.raw)) return; // v0.14 : identité Tailscale à la place du token
  if (!tokenOk(requestToken(req))) {
    return reply.code(401).send({ error: { code: "unauthorized", message: tr`Token absent ou invalide` } });
  }
});

/* ---------- langue des messages : celle de l'app qui vient de parler (v0.16) ---------- */
app.addHook("onRequest", async (req) => {
  // pas /api/files ni /ws : le navigateur y met sa propre langue, pas celle choisie dans l'app
  if (req.url.startsWith("/api/") && !req.url.startsWith("/api/files") && !req.url.startsWith("/api/health")) useLanguageOf(req.headers["accept-language"]);
});

/* ---------- erreurs au format du contrat ---------- */
app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
  if (err instanceof ApiError) {
    return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
  }
  const status = err.statusCode ?? 500;
  const code =
    status === 413 ? "payload_too_large" : status === 415 ? "unsupported_media" : status === 404 ? "not_found" : status < 500 ? "bad_request" : "internal";
  if (status >= 500) app.log.error(err);
  return reply.code(status).send({ error: { code, message: err.message } });
});
registerHubStatic(app);
app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "not_found", message: tr`Route inconnue` } }));

/* ---------- JSON tolérant : corps vide accepté (ex. DELETE/POST sans corps) ---------- */
app.removeContentTypeParser("application/json");
app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
  const text = String(body ?? "").trim();
  if (!text) return done(null, {});
  try {
    done(null, JSON.parse(text));
  } catch {
    done(new ApiError(400, "bad_request", tr`JSON invalide`), undefined);
  }
});

/* ---------- routes ---------- */
await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

app.get("/api/health", { logLevel: "warn" }, async () => ({ ok: true, version: SERVER_VERSION, contractVersion: CONTRACT_VERSION, serverTime: new Date().toISOString(), ...hostInfo() }));

app.get("/api/projects", async () => {
  refreshProjectIds();
  const sessions = listSessions({});
  const projects: Project[] = (await listProjectBasesFresh()).map((p) => ({
    ...p,
    activeSessions: sessions.filter((s) => s.projectId === p.id && s.status !== "done").length,
  }));
  return { projects };
});

app.get("/api/projects/:id/conversations", async (req) => {
  const { id } = req.params as { id: string };
  const project = getProject(id);
  if (!project) throw new ApiError(404, "not_found", tr`Projet inconnu`);
  const limit = Math.min(100, Math.max(1, Number((req.query as { limit?: string }).limit ?? 20) || 20));
  return { conversations: listConversations(project.path, limit) };
});

app.get("/api/sessions", async (req) => {
  const q = req.query as { status?: string; projectId?: string; source?: string; all?: string };
  return { sessions: listSessions(q) };
});

const IMAGE_BODY_LIMIT = 40 * 1024 * 1024; // v0.7 : jusqu'à 5 images de 5 Mo en base64

app.post("/api/sessions", { bodyLimit: IMAGE_BODY_LIMIT }, async (req, reply) => {
  const session = await createSession((req.body ?? {}) as CreateSessionBody);
  return reply.code(201).send({ session });
});

app.get("/api/sessions/:id", async (req) => {
  const { id } = req.params as { id: string };
  return { session: requireSession(id) };
});

app.get("/api/sessions/:id/messages", async (req) => {
  const { id } = req.params as { id: string };
  requireSession(id);
  const q = req.query as { after?: string; limit?: string };
  const after = Math.max(0, Number(q.after ?? 0) || 0);
  const limit = Math.min(2000, Math.max(1, Number(q.limit ?? 500) || 500));
  return getMessages(id, after, limit);
});

app.post("/api/sessions/:id/messages", { bodyLimit: IMAGE_BODY_LIMIT }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const body = (req.body ?? {}) as { text?: unknown; images?: unknown };
  const text = typeof body.text === "string" ? body.text : "";
  const hasImages = Array.isArray(body.images) && body.images.length > 0;
  if (!text.trim() && !hasImages) throw new ApiError(400, "bad_request", tr`text manquant`);
  assertNotOpenElsewhere(requireSession(id));
  const driver = requireDriver(id);
  const { queued } = await driver.send(text, saveImages(body.images));
  return reply.code(202).send({ accepted: true, queued });
});

app.post("/api/sessions/:id/permissions/:requestId", async (req) => {
  const { id, requestId } = req.params as { id: string; requestId: string };
  const body = (req.body ?? {}) as DecisionBody;
  const request = requireDriver(id).resolveRequest(requestId, body);
  return { ok: true, request, decision: body.decision };
});

/** v0.17 — continuer ce travail avec une autre IA. */
app.post("/api/sessions/:id/handoff", async (req, reply) => {
  const { id } = req.params as { id: string };
  return reply.code(201).send({ session: await handoff(id, (req.body ?? {}) as HandoffBody) });
});

app.post("/api/sessions/:id/interrupt", async (req, reply) => {
  const { id } = req.params as { id: string };
  await requireDriver(id).interrupt();
  return reply.code(202).send({ ok: true });
});

app.patch("/api/sessions/:id", async (req) => {
  const { id } = req.params as { id: string };
  return { session: await patchSession(id, (req.body ?? {}) as PatchSessionBody) };
});

app.delete("/api/sessions/:id", async (req) => {
  const { id } = req.params as { id: string };
  const s = requireSession(id);
  await requireDriver(id).close();
  return { ok: true, session: s };
});

/** §7 ter.2 bis (v0.7) — écran du terminal et touches, sessions tmux. */
function requireTmux(id: string): TmuxSession {
  const d = requireDriver(id);
  if (d.session.source !== "tmux" || !(d instanceof TmuxSession)) {
    throw new ApiError(501, "not_supported", tr`Seulement pour les sessions tmux (terminal pilotable)`);
  }
  return d;
}

app.get("/api/sessions/:id/screen", { logLevel: "warn" }, async (req) => {
  const { id } = req.params as { id: string };
  const lines = Math.min(2000, Math.max(0, Number((req.query as { lines?: string }).lines ?? 0) || 0));
  return requireTmux(id).screen(lines);
});

app.post("/api/sessions/:id/keys", async (req) => {
  const { id } = req.params as { id: string };
  await requireTmux(id).keys(((req.body ?? {}) as { keys?: unknown }).keys);
  return { ok: true };
});

/** §7 ter.2 — mettre la session au premier plan sur la machine. */
app.post("/api/sessions/:id/terminal", async (req) => {
  const { id } = req.params as { id: string };
  await showOnHost(requireSession(id));
  return { ok: true };
});

app.get("/ws", { websocket: true }, (socket) => {
  addClient(socket);
  sendTo(socket, "hello", { contractVersion: CONTRACT_VERSION, serverVersion: SERVER_VERSION, serverStartedAt: startedAt, ...hostInfo() });
  socket.on("message", (raw) => {
    try {
      const m = JSON.parse(raw.toString());
      if (m?.type === "ping") sendTo(socket, "pong", {});
      else if (m?.type === "presence") setPresence(socket, m);
    } catch {
      /* ignoré */
    }
  });
});

/* ---------- §7 quater (v0.8) — notifications push ---------- */
app.get("/api/push/vapid", async () => ({ publicKey: vapidPublicKey() }));
app.post("/api/push/subscriptions", async (req, reply) => {
  addSubscription(req.body);
  return reply.code(201).send({ ok: true });
});
app.delete("/api/push/subscriptions", async (req) => {
  removeSubscription(((req.body ?? {}) as { endpoint?: unknown }).endpoint);
  return { ok: true };
});
app.post("/api/push/test", async (req) => {
  await sendTest(((req.body ?? {}) as { endpoint?: unknown }).endpoint);
  return { ok: true };
});

/* ---------- §7 quinquies / sexies / septies (v0.9) ---------- */
app.get("/api/engines", { logLevel: "warn" }, async () => ({ engines: await listEngines() }));
app.post("/api/engines/hermes/warmup", async (req, reply) => {
  const body = (req.body ?? {}) as { model?: unknown; projectPath?: unknown; reasoning?: unknown };
  const eng = await hermesEngine();
  if (!eng.available) throw new ApiError(503, "internal", eng.reason ?? tr`Hermes indisponible`);
  const model = typeof body.model === "string" && body.model ? body.model : eng.defaultModel;
  if (!model || !eng.models?.some((m) => m.id === model)) throw new ApiError(400, "bad_request", tr`Modèle LM Studio inconnu : ${model}`);
  const m = eng.models!.find((x) => x.id === model)!;
  const reasoning = typeof body.reasoning === "string" && body.reasoning ? body.reasoning : undefined;
  if (reasoning && !m.reasoningOptions?.includes(reasoning)) throw new ApiError(400, "bad_request", tr`reasoning non accepté par ${m.name}`);
  const cwd = body.projectPath !== undefined ? resolveProjectPath(body.projectPath).cwd : os.homedir();
  return reply.code(202).send({ ok: true, model, ...warmupHermes(model, cwd, reasoning) });
});
/* ---------- §7 nonies (v0.14) — widget iPhone ---------- */
app.get("/api/widget", { logLevel: "warn" }, async (_req, reply) => {
  reply.header("Cache-Control", "no-store");
  return widgetSummary();
});

/* ---------- §7 octies (v0.11) — modèles LM Studio ---------- */
app.get("/api/lmstudio/models", { logLevel: "warn" }, async () => localModels());
app.post("/api/lmstudio/models/unload", async (req) => unloadModel((req.body ?? {}) as Record<string, unknown>));
app.post("/api/lmstudio/models/load", async (req) => loadModel((req.body ?? {}) as Record<string, unknown>));

app.get("/api/usage", { logLevel: "warn" }, async (req) => {
  const r = (req.query as { refresh?: string }).refresh;
  return { usage: await getUsage(r === "1" || r === "true") };
});
app.get("/api/files", { logLevel: "warn" }, async (req, reply) => {
  const q = req.query as { path?: string; maxWidth?: string };
  // v0.12 : vidéos — lecture par morceaux (Range, indispensable pour Safari iOS), ou vignette JPEG avec maxWidth
  const video = videoFile(q.path);
  if (video) {
    reply.header("Cache-Control", "private, max-age=86400").header("X-Content-Type-Options", "nosniff");
    if (q.maxWidth) return reply.header("Content-Type", "image/jpeg").send(await videoPoster(video, q.maxWidth));
    reply.header("Content-Type", video.mediaType).header("Accept-Ranges", "bytes");
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? "").trim());
    if (!range || (!range[1] && !range[2])) {
      return reply.header("Content-Length", String(video.size)).send(fs.createReadStream(video.path));
    }
    let start = range[1] ? Number(range[1]) : Math.max(0, video.size - Number(range[2]));
    let end = range[1] && range[2] ? Number(range[2]) : video.size - 1;
    end = Math.min(end, video.size - 1);
    if (start > end || start >= video.size) {
      return reply.code(416).header("Content-Range", `bytes */${video.size}`).send();
    }
    start = Math.max(0, start);
    return reply
      .code(206)
      .header("Content-Range", `bytes ${start}-${end}/${video.size}`)
      .header("Content-Length", String(end - start + 1))
      .send(fs.createReadStream(video.path, { start, end }));
  }
  const { data, mediaType } = await readImageFile(q.path, q.maxWidth);
  return reply
    .header("Content-Type", mediaType)
    .header("Cache-Control", "private, max-age=86400")
    .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
    .header("X-Content-Type-Options", "nosniff")
    .send(data);
});

await registerExtraRoutes(app);

/**
 * Facultatif (LOCAL_PROXY_PORT) : port local dédié à `tailscale serve`, si un autre programme occupe déjà
 * 127.0.0.1:<PORT>. Simple relais TCP (HTTP et WebSocket) vers le serveur sur son adresse réseau.
 */
function startLocalProxy() {
  const port = Number(process.env.LOCAL_PROXY_PORT ?? 0);
  const target = localAddresses().find((a) => a.tailscale)?.address ?? localAddresses()[0]?.address;
  if (!port || !target) return;
  const srv = net.createServer((client) => {
    const upstream = net.connect(env.port, target);
    client.pipe(upstream).pipe(client);
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", end);
    upstream.on("error", end);
  });
  srv.on("error", (e) => app.log.warn(`relais local ${port} : ${e.message}`));
  srv.listen(port, "127.0.0.1", () => app.log.info(tr`relais pour tailscale serve : 127.0.0.1:${port} → ${target}:${env.port}`));
}

/* ---------- logs : rotation simple au démarrage (launchd garde le fichier ouvert en ajout ; Windows : scripts/service.mjs) ---------- */
if (!IS_WIN) for (const f of ["agent-hub.log", "agent-hub.err.log"]) {
  const file = path.join(SERVER_ROOT, "logs", f);
  try {
    if (fs.statSync(file).size > 20 * 1024 * 1024) {
      fs.copyFileSync(file, `${file}.1`);
      fs.truncateSync(file, 0);
    }
  } catch {
    /* pas de fichier */
  }
}

/* ---------- démarrage ---------- */
initSessions();
await listProjectBasesFresh(); // premier scan des projets (au plus 3 s : une autorisation macOS peut être en attente)
await app.listen({ port: env.port, host: env.host });
await startTmuxMonitor({ info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) });
await startCliMonitor({ info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) });
writeHooksSettingsFile();
startTerminalWatcher({ info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) });
startLocalProxy();
startPush();
startUsageWatch();
startHermesAutoWarm({ info: (m) => app.log.info(m) });
startLmStudioWatch();
startKeepAwake((m) => app.log.info(m));
for (const a of localAddresses()) {
  app.log.info(tr`agenthub prêt : http://${a.address}:${env.port}${a.tailscale ? "  (Tailscale)" : ""}`);
}

let stopping = false;
async function shutdown(why: string) {
  if (stopping) process.exit(1);
  stopping = true;
  app.log.info(tr`${why} : arrêt…`);
  stopTmuxMonitor();
  stopWhisperServer();
  setTimeout(() => process.exit(0), 8000).unref(); // une connexion qui traîne ne doit pas bloquer l'arrêt
  await shutdownSessions();
  await app.close();
  process.exit(0);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void shutdown(sig));
// Windows n'a pas de SIGTERM : le superviseur (scripts/service.mjs) demande l'arrêt par IPC.
process.on("message", (m) => m === "shutdown" && void shutdown("superviseur"));
process.on("disconnect", () => void shutdown(tr`superviseur arrêté`));
