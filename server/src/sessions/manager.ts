import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { emit } from "../bus.js";
import { loadConfig } from "../config.js";
import { HOST } from "../platform.js";
import { findProjectFor, resolveProjectPath } from "../projects.js";
import { allSessions, appendMessage, getSession, loadStore, putSession, saveSessionsNow } from "../store.js";
import { ApiError, EFFORT_LEVELS, ENGINE_IDS, PERMISSION_MODES, type EffortLevel, type PermissionMode, type Session } from "../types.js";
import { SdkSession, type SessionDriver } from "./sdkSession.js";
import { launchInTerminal } from "../tmux/launch.js";
import { liveTmuxSession } from "../tmux/monitor.js";
import { launchCli } from "../cli/monitor.js";
import type { CliEngine } from "../cli/adapters.js";
import { conversationOpen, findConversation, readConversation } from "../conversations.js";
import { imagesMarker, saveImages } from "../uploads.js";
import { HermesSession } from "../hermes/hermesSession.js";
import { HERMES_MODES, hermesDefaultMode, hermesEngine } from "../hermes/engines.js";
import { tr } from "../i18n.js";

const drivers = new Map<string, SessionDriver>();

/** Au démarrage : les sessions SDK d'une exécution précédente n'ont plus de process → "done" (reprenables). */
export function initSessions() {
  for (const s of loadStore()) {
    if (s.source !== "sdk") continue;
    if (s.status !== "done") {
      s.status = "done";
      s.error = undefined;
    }
    const cwd = fs.existsSync(s.projectPath) ? s.projectPath : undefined;
    if (cwd) drivers.set(s.id, s.engine === "hermes" ? new HermesSession(s, cwd) : new SdkSession(s, cwd));
  }
  saveSessionsNow();
}

/** Enregistre un driver externe (sessions tmux, phase 2). */
export function registerDriver(driver: SessionDriver, isNew: boolean) {
  drivers.set(driver.session.id, driver);
  putSession(driver.session);
  if (isNew) emit("session.created", { session: driver.session });
}

export function unregisterDriver(id: string) {
  drivers.delete(id);
}

const DONE_HIDDEN_AFTER_MS = 7 * 24 * 3600 * 1000;

export function listSessions(filter: { status?: string; projectId?: string; source?: string; all?: string }): Session[] {
  const statuses = filter.status?.split(",").map((s) => s.trim()).filter(Boolean);
  const all = filter.all === "1" || filter.all === "true";
  const cutoff = new Date(Date.now() - DONE_HIDDEN_AFTER_MS).toISOString();
  return allSessions()
    .filter((s) => all || s.status !== "done" || s.updatedAt >= cutoff)
    .filter((s) => !statuses?.length || statuses.includes(s.status))
    .filter((s) => !filter.projectId || s.projectId === filter.projectId)
    .filter((s) => !filter.source || s.source === filter.source)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function requireSession(id: string): Session {
  const s = getSession(id);
  if (!s) throw new ApiError(404, "not_found", tr`Session inconnue`);
  return s;
}

export function requireDriver(id: string): SessionDriver {
  requireSession(id);
  const d = drivers.get(id);
  if (!d) throw new ApiError(409, "conflict", tr`Session non pilotable (dossier du projet introuvable ?)`);
  return d;
}

export type CreateSessionBody = {
  projectPath?: unknown;
  prompt?: unknown;
  title?: unknown;
  permissionMode?: unknown;
  model?: unknown;
  runIn?: unknown;
  openWindow?: unknown;
  resumeFrom?: unknown;
  images?: unknown;
  engine?: unknown;
  effort?: unknown;
  reasoning?: unknown;
};

function parseEffort(v: unknown): EffortLevel | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!EFFORT_LEVELS.includes(v as EffortLevel)) throw new ApiError(400, "bad_request", tr`effort invalide (attendu : ${EFFORT_LEVELS.join(", ")})`);
  return v as EffortLevel;
}

export async function createSession(body: CreateSessionBody): Promise<Session> {
  const runIn = body.runIn ?? "sdk";
  if (runIn !== "sdk" && runIn !== "terminal") throw new ApiError(400, "bad_request", tr`runIn doit valoir "sdk" ou "terminal"`);
  const engine = body.engine ?? "claude";
  if (engine !== "claude" && engine !== "hermes" && !isCli(engine)) throw new ApiError(400, "bad_request", tr`engine doit valoir ${ENGINE_IDS.map((e) => `"${e}"`).join(", ")}`);
  // la reprise suit le moteur de la session d'origine
  const from = typeof body.resumeFrom === "string" ? getSession(body.resumeFrom)?.engine : undefined;
  const cli = isCli(engine) ? engine : isCli(from) ? from : undefined;
  if (cli) return createCliSession(cli, { ...body, ...(body.runIn === "sdk" && from ? { runIn: "terminal" } : {}) });
  if (engine === "hermes") return createHermesSession(body);
  if (runIn === "terminal") return createTerminalSession(body);
  if (body.resumeFrom !== undefined) return resumeInHub(body);
  const { cwd, project } = resolveProjectPath(body.projectPath);
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const hasImages = Array.isArray(body.images) && body.images.length > 0;
  if (!prompt && !hasImages) throw new ApiError(400, "bad_request", tr`prompt vide`);
  const mode = parseMode(body.permissionMode);
  const title =
    typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : prompt.replace(/\s+/g, " ").slice(0, 80) || tr`Image jointe`;
  const now = new Date().toISOString();
  const session: Session = {
    id: randomUUID(),
    source: "sdk",
    projectId: project.id,
    projectPath: cwd,
    title,
    status: "running",
    permissionMode: mode,
    model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined,
    ...(parseEffort(body.effort) ? { effort: parseEffort(body.effort) } : {}),
    createdAt: now,
    updatedAt: now,
    pendingRequests: [],
    lastSeq: 0,
    stats: { turns: 0, costUsd: 0 },
  };
  putSession(session);
  const driver = new SdkSession(session, cwd);
  drivers.set(session.id, driver);
  emit("session.created", { session });
  await driver.send(prompt, saveImages(body.images));
  return session;
}

/**
 * v0.15 — reprendre dans le hub (runIn "sdk") : `resumeFrom` = "claude:<id>" (conversation passée, même jamais vue
 * par le hub) ou l'id d'une session terminée. Seul moyen de reprendre là où il n'y a pas de tmux (Windows).
 * L'historique est recopié du transcript ; sans prompt, la session attend le premier message.
 */
async function resumeInHub(body: CreateSessionBody): Promise<Session> {
  if (typeof body.resumeFrom !== "string") throw new ApiError(400, "bad_request", tr`resumeFrom doit être un Session.id ou "claude:<id>"`);
  const old = body.resumeFrom.startsWith("claude:") ? undefined : requireSession(body.resumeFrom);
  if (old && old.status !== "done") throw new ApiError(409, "conflict", tr`La session à reprendre doit être terminée (status done)`);
  if (old?.engine === "hermes") throw new ApiError(400, "bad_request", tr`Session Hermes : envoie-lui un message pour la reprendre`);
  const claudeId = old ? old.claudeSessionId : body.resumeFrom.slice(7);
  if (!claudeId) throw new ApiError(409, "conflict", tr`Cette session n'a pas encore de conversation Claude à reprendre`);
  if (conversationOpen(claudeId)) throw new ApiError(409, "conflict", tr`Cette conversation est déjà ouverte (terminal du ${HOST} ou hub)`);
  const conv = findConversation(claudeId);
  if (!conv) throw new ApiError(404, "not_found", tr`Conversation Claude Code introuvable`);
  const dir = conv.cwd ?? old?.projectPath;
  if (!dir) throw new ApiError(409, "conflict", tr`Dossier de la conversation inconnu`);
  const { cwd, project } = resolveProjectPath(dir);
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const images = saveImages(body.images);
  const mode = parseMode(body.permissionMode);

  // Déjà une session du hub sur cette conversation : on la rouvre au lieu d'en créer une deuxième.
  let session = allSessions().find((s) => s.source === "sdk" && s.engine !== "hermes" && s.claudeSessionId === claudeId && drivers.has(s.id));
  const now = new Date().toISOString();
  if (!session) {
    const { drafts, title } = readConversation(conv.file);
    const asked = typeof body.title === "string" ? body.title.trim() : "";
    session = {
      id: randomUUID(),
      source: "sdk",
      claudeSessionId: claudeId,
      projectId: project.id,
      projectPath: cwd,
      title: (asked || old?.title || title || project.name).slice(0, 80),
      status: "waiting_input",
      permissionMode: mode,
      createdAt: now,
      updatedAt: now,
      pendingRequests: [],
      lastSeq: 0,
      stats: { turns: 0, costUsd: 0 },
    };
    for (const d of drafts) appendMessage(session, d);
    drivers.set(session.id, new SdkSession(session, cwd));
  }
  session.status = "waiting_input";
  session.permissionMode = mode;
  if (typeof body.model === "string" && body.model.trim()) session.model = body.model.trim();
  const effort = parseEffort(body.effort);
  if (effort) session.effort = effort;
  session.updatedAt = now;
  putSession(session);
  emit("session.created", { session });
  if (prompt || images.length) await requireDriver(session.id).send(prompt, images);
  return session;
}

/** §7 quinquies (v0.9) — session Hermes Agent sur un modèle LM Studio. */
async function createHermesSession(body: CreateSessionBody): Promise<Session> {
  if ((body.runIn ?? "sdk") !== "sdk") throw new ApiError(501, "not_supported", tr`Hermes tourne seulement dans le hub (runIn "sdk")`);
  if (body.resumeFrom !== undefined) throw new ApiError(400, "bad_request", tr`resumeFrom n'est pas accepté pour Hermes`);
  const { cwd, project } = resolveProjectPath(body.projectPath);
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const hasImages = Array.isArray(body.images) && body.images.length > 0;
  if (!prompt && !hasImages) throw new ApiError(400, "bad_request", tr`prompt vide`);
  let mode: PermissionMode = hermesDefaultMode();
  if (body.permissionMode !== undefined) {
    if (!HERMES_MODES.includes(body.permissionMode as PermissionMode)) {
      throw new ApiError(400, "bad_request", tr`permissionMode non disponible pour Hermes (attendu : ${HERMES_MODES.join(", ")})`);
    }
    mode = body.permissionMode as PermissionMode;
  }
  const eng = await hermesEngine();
  if (!eng.available) throw new ApiError(503, "internal", eng.reason ?? tr`Hermes indisponible`);
  const modelId = typeof body.model === "string" && body.model.trim() ? body.model.trim() : eng.defaultModel;
  const model = eng.models?.find((m) => m.id === modelId);
  if (!model) throw new ApiError(400, "bad_request", tr`Modèle LM Studio inconnu : ${modelId}`);
  if (hasImages && !model.vision) throw new ApiError(400, "bad_request", tr`${model.name} n'accepte pas les images`);
  let reasoning: string | undefined;
  if (body.reasoning !== undefined && body.reasoning !== null && body.reasoning !== "") {
    if (typeof body.reasoning !== "string" || !model.reasoningOptions?.includes(body.reasoning)) {
      throw new ApiError(400, "bad_request", tr`reasoning non accepté par ${model.name} (attendu : ${(model.reasoningOptions ?? []).join(", ") || tr`aucun réglage`})`);
    }
    reasoning = body.reasoning;
  }
  const images = saveImages(body.images);
  const title =
    typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : prompt.replace(/\s+/g, " ").slice(0, 80) || tr`Image jointe`;
  const now = new Date().toISOString();
  const session: Session = {
    id: randomUUID(),
    source: "sdk",
    engine: "hermes",
    projectId: project.id,
    projectPath: cwd,
    title,
    status: "running",
    permissionMode: mode,
    model: model.id,
    ...(reasoning ? { reasoning } : {}),
    createdAt: now,
    updatedAt: now,
    pendingRequests: [],
    lastSeq: 0,
    stats: { turns: 0, costUsd: 0 },
  };
  putSession(session);
  const driver = new HermesSession(session, cwd);
  drivers.set(session.id, driver);
  emit("session.created", { session });
  await driver.send(prompt, images);
  return session;
}

const isCli = (e: unknown): e is CliEngine => e === "gemini" || e === "codex";

/** §7 decies (v0.17) — Gemini et Codex, toujours dans un terminal. */
async function createCliSession(engine: CliEngine, body: CreateSessionBody): Promise<Session> {
  const label = engine === "gemini" ? "Gemini" : "Codex";
  if (body.runIn !== undefined && body.runIn !== "terminal") throw new ApiError(501, "not_supported", tr`${label} tourne seulement dans un terminal (runIn "terminal")`);
  const permissionMode = (body.permissionMode ?? "auto") as PermissionMode;
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : undefined;
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  const effort = engine === "codex" ? parseEffort(body.effort) : undefined; // Gemini : l'effort fait partie du modèle
  const openWindow = body.openWindow === undefined ? true : body.openWindow === true;
  const promptWithImages = () =>
    [typeof body.prompt === "string" ? body.prompt.trim() : "", imagesMarker(saveImages(body.images))].filter(Boolean).join("\n\n") || undefined;
  if (body.resumeFrom !== undefined) {
    const old = typeof body.resumeFrom === "string" ? requireSession(body.resumeFrom) : undefined;
    if (old?.engine !== engine) throw new ApiError(400, "bad_request", tr`resumeFrom doit être l'id d'une session ${label}`);
    if (old.status !== "done") throw new ApiError(409, "conflict", tr`La session à reprendre doit être terminée (status done)`);
    const resumeConversationId = engine === "gemini" ? old.geminiConversationId : old.codexSessionId;
    if (!resumeConversationId) throw new ApiError(409, "conflict", tr`Cette session n'a pas encore de conversation à reprendre`);
    if (!fs.existsSync(old.projectPath)) throw new ApiError(404, "not_found", tr`Dossier du projet introuvable`);
    return launchCli(engine, {
      cwd: old.projectPath,
      projectId: findProjectFor(old.projectPath)?.id ?? old.projectId,
      prompt: promptWithImages(),
      title: title ?? old.title,
      permissionMode,
      model: model ?? old.model,
      modelChosen: !!model,
      effort: effort ?? old.effort,
      resumeConversationId,
      openWindow,
    });
  }
  const { cwd, project } = resolveProjectPath(body.projectPath);
  return launchCli(engine, { cwd, projectId: project.id, prompt: promptWithImages(), title, permissionMode, model, effort, openWindow });
}

function parseMode(v: unknown): PermissionMode {
  if (v === undefined) return loadConfig().defaultPermissionMode;
  if (!PERMISSION_MODES.includes(v as PermissionMode)) {
    throw new ApiError(400, "bad_request", tr`permissionMode invalide (attendu : ${PERMISSION_MODES.join(", ")})`);
  }
  return v as PermissionMode;
}

/** runIn "terminal" (§7 ter) : vrai claude interactif dans tmux, éventuellement reprise d'une session terminée. */
async function createTerminalSession(body: CreateSessionBody): Promise<Session> {
  const prompt = [typeof body.prompt === "string" ? body.prompt.trim() : "", imagesMarker(saveImages(body.images))].filter(Boolean).join("\n\n");
  const mode = parseMode(body.permissionMode);
  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : undefined;
  const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  const openWindow = body.openWindow === undefined ? true : body.openWindow === true;
  const effort = parseEffort(body.effort);
  if (typeof body.resumeFrom === "string" && body.resumeFrom.startsWith("claude:")) {
    // v0.6 : conversation Claude Code passée, même jamais vue par le hub.
    const claudeId = body.resumeFrom.slice(7);
    const conv = findConversation(claudeId);
    if (!conv) throw new ApiError(404, "not_found", tr`Conversation Claude Code introuvable`);
    if (!conv.cwd) throw new ApiError(409, "conflict", tr`Dossier de la conversation inconnu`);
    if (conversationOpen(claudeId)) throw new ApiError(409, "conflict", tr`Cette conversation est déjà ouverte (terminal du ${HOST} ou hub)`);
    const { cwd, project } = resolveProjectPath(conv.cwd);
    return launchInTerminal({ cwd, projectId: project.id, prompt: prompt || undefined, title, permissionMode: mode, model, effort, resumeClaudeId: claudeId, openWindow });
  }
  if (body.resumeFrom !== undefined) {
    if (typeof body.resumeFrom !== "string") throw new ApiError(400, "bad_request", tr`resumeFrom doit être un Session.id ou "claude:<id>"`);
    const old = requireSession(body.resumeFrom);
    if (old.status !== "done") throw new ApiError(409, "conflict", tr`La session à reprendre doit être terminée (status done)`);
    if (!old.claudeSessionId) throw new ApiError(409, "conflict", tr`Cette session n'a pas encore de conversation Claude à reprendre`);
    if (!fs.existsSync(old.projectPath)) throw new ApiError(404, "not_found", tr`Dossier du projet introuvable`);
    if (conversationOpen(old.claudeSessionId)) throw new ApiError(409, "conflict", tr`Cette conversation est déjà ouverte (terminal du ${HOST} ou hub)`);
    return launchInTerminal({
      cwd: old.projectPath,
      projectId: findProjectFor(old.projectPath)?.id ?? old.projectId,
      prompt: prompt || undefined,
      title,
      permissionMode: mode,
      model,
      effort,
      resumeClaudeId: old.claudeSessionId,
      openWindow,
    });
  }
  // v0.6 : sans prompt, un claude interactif s'ouvre simplement dans le dossier.
  const { cwd, project } = resolveProjectPath(body.projectPath);
  return launchInTerminal({ cwd, projectId: project.id, prompt: prompt || undefined, title, permissionMode: mode, model, effort, openWindow });
}

/** Une session SDK terminée dont la conversation est rouverte dans un terminal ne doit pas être reprise en parallèle. */
export function assertNotOpenElsewhere(s: Session) {
  if (s.source === "sdk" && s.status === "done" && s.claudeSessionId && liveTmuxSession(s.claudeSessionId)) {
    throw new ApiError(409, "conflict", tr`Cette conversation est ouverte dans un terminal sur le ${HOST} : continue-la là-bas (ou dans sa session tmux du hub)`);
  }
}

/** Recalcule projectId (les ids de projets peuvent changer si config.json change). */
export function refreshProjectIds() {
  for (const s of allSessions()) {
    const p = findProjectFor(s.projectPath);
    if (p && p.id !== s.projectId) s.projectId = p.id;
  }
}

export type PatchSessionBody = { permissionMode?: unknown; title?: unknown; model?: unknown; effort?: unknown; reasoning?: unknown };

/** PATCH /api/sessions/:id — permissionMode (sdk) et/ou title. */
export async function patchSession(id: string, body: PatchSessionBody): Promise<Session> {
  const driver = requireDriver(id);
  const s = driver.session;
  if (body.permissionMode === undefined && body.title === undefined && body.model === undefined && body.effort === undefined && body.reasoning === undefined) {
    throw new ApiError(400, "bad_request", tr`Rien à modifier (permissionMode, title, model, effort ou reasoning)`);
  }
  if (body.model !== undefined) {
    if (typeof body.model !== "string" || !body.model.trim()) throw new ApiError(400, "bad_request", tr`model vide`);
    if (!driver.setModel) throw new ApiError(501, "not_supported", tr`Impossible de changer de modèle pour cette session`);
    if (body.model.trim() !== s.model) await driver.setModel(body.model.trim());
  }
  if (body.reasoning !== undefined) {
    if (!driver.setReasoning) throw new ApiError(501, "not_supported", tr`La réflexion se règle seulement pour les sessions Hermes`);
    const m = (await hermesEngine()).models?.find((x) => x.id === s.model);
    if (typeof body.reasoning !== "string" || !m?.reasoningOptions?.includes(body.reasoning)) {
      throw new ApiError(400, "bad_request", tr`reasoning non accepté par ce modèle (attendu : ${(m?.reasoningOptions ?? []).join(", ") || tr`aucun réglage`})`);
    }
    if (body.reasoning !== s.reasoning) await driver.setReasoning(body.reasoning);
  }
  if (body.effort !== undefined) {
    const effort = parseEffort(body.effort);
    if (!effort) throw new ApiError(400, "bad_request", tr`effort vide`);
    if (!driver.setEffort) throw new ApiError(501, "not_supported", tr`L'effort ne se règle pas pour cette session`);
    if (effort !== s.effort) await driver.setEffort(effort);
  }
  if (body.permissionMode !== undefined) {
    if (!PERMISSION_MODES.includes(body.permissionMode as PermissionMode)) {
      throw new ApiError(400, "bad_request", tr`permissionMode invalide (attendu : ${PERMISSION_MODES.join(", ")})`);
    }
    if (s.engine === "hermes" && !HERMES_MODES.includes(body.permissionMode as PermissionMode)) {
      throw new ApiError(400, "bad_request", tr`permissionMode non disponible pour Hermes (attendu : ${HERMES_MODES.join(", ")})`);
    }
    if (s.permissionMode !== body.permissionMode) await driver.setPermissionMode(body.permissionMode as PermissionMode);
  }
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) throw new ApiError(400, "bad_request", tr`title vide`);
    const title = body.title.trim().slice(0, 80);
    if (title !== s.title) {
      s.title = title;
      s.updatedAt = new Date().toISOString();
      putSession(s);
      emit("session.updated", { session: s });
    }
  }
  return s;
}

export async function shutdownSessions() {
  await Promise.allSettled([...drivers.values()].filter((d) => d.session.source === "sdk").map((d) => d.close()));
  saveSessionsNow();
}
