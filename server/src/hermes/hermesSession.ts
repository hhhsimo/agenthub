import { randomUUID } from "node:crypto";
import { emit } from "../bus.js";
import { appendMessage, saveSessionsSoon } from "../store.js";
import {
  ApiError,
  type DoneReason,
  type MessageDraft,
  type PendingRequest,
  type PermissionMode,
  type ResolvedBy,
  type Session,
  type SessionStatus,
} from "../types.js";
import type { SavedImage } from "../uploads.js";
import type { DecisionBody, SessionDriver } from "../sessions/sdkSession.js";
import { AcpConnection, lastErrorLine } from "./acp.js";
import { hermesLaunch, HERMES_MODES, markWarm } from "./engines.js";
import { tr } from "../i18n.js";

/**
 * §7 quinquies (v0.9) — une session Hermes Agent (modèle local LM Studio) pilotée par ACP (`hermes acp`).
 * Même interface que les sessions SDK : messages normalisés, permissions vers le hub, interruption, reprise.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const MAX_RESULT_CHARS = 20_000;

/** permissionMode du hub → mode ACP de Hermes (politique d'édition). */
const MODE_MAP: Record<string, string> = {
  bypassPermissions: "dont_ask",
  auto: "dont_ask",
  acceptEdits: "accept_edits",
  default: "default",
};

type Pending = {
  req: PendingRequest;
  options: { optionId: string; kind: string }[];
  resolve: (outcome: any) => void;
  timer?: NodeJS.Timeout;
};

export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, HERMES_ACCEPT_HOOKS: "1", ...extra };
  delete e.PYTHONPATH;
  delete e.PYTHONHOME;
  for (const k of Object.keys(e)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDECODE" || k === "TMUX" || k === "TMUX_PANE") delete e[k];
  return e;
}

function contentText(content: any): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c: any) => {
      if (c?.type === "content") return c.content?.type === "text" ? c.content.text : c.content?.type ? `[${c.content.type}]` : "";
      if (c?.type === "diff") return `--- ${c.path}\n${c.newText ?? ""}`;
      if (c?.type === "terminal") return "[terminal]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Entrée « à la Claude » reconstruite depuis un tool_call ACP (Hermes n'envoie pas rawInput). */
function toolInput(u: any): Record<string, unknown> {
  const raw = u.rawInput;
  if (raw && typeof raw === "object") {
    // Demandes d'édition : { tool: "write_file", arguments: { path, content } }
    if (raw.arguments && typeof raw.arguments === "object") {
      const a = raw.arguments as Record<string, unknown>;
      return { ...a, ...(typeof a.path === "string" ? { file_path: a.path } : {}) };
    }
    return raw;
  }
  const input: Record<string, unknown> = {};
  const content = Array.isArray(u.content) ? u.content : [];
  const diff = content.find((c: any) => c?.type === "diff");
  if (diff) {
    input.file_path = diff.path;
    if (diff.oldText != null) input.old_string = diff.oldText;
    input.new_string = diff.newText ?? "";
  }
  const text = contentText(content.filter((c: any) => c?.type === "content"));
  if (u.kind === "execute" && text.startsWith("$ ")) input.command = text.slice(2).split("\n")[0];
  else if (text && !diff) input.description = text.slice(0, 2000);
  const loc = Array.isArray(u.locations) ? u.locations[0]?.path : undefined;
  if (loc && !input.file_path) input.path = loc;
  return input;
}

function toolName(u: any): string {
  const t = String(u.title ?? "");
  const m = t.match(/^([a-z][a-z0-9_]*)\s*[:(]/i);
  return m ? m[1] : (u.kind ?? "tool");
}

export class HermesSession implements SessionDriver {
  private conn?: AcpConnection;
  private starting?: Promise<void>;
  private alive = false;
  private closing = false;
  private interrupting = false;
  private replaying = false;
  private turnRunning = false;
  private draining = false;
  private queue: { text: string; images: SavedImage[] }[] = [];
  private pending = new Map<string, Pending>();
  private partial: { kind: "text" | "thinking"; streamId: string; text: string } | undefined;
  private tools = new Map<string, { name: string; done: boolean }>();
  private turnStartedAt = 0;

  constructor(
    public readonly session: Session,
    private readonly cwd: string,
  ) {}

  /* ---------- statut / messages ---------- */

  private setStatus(status: SessionStatus, error?: string) {
    const previous = this.session.status;
    this.session.error = status === "error" ? error : undefined;
    if (previous === status) return;
    this.session.status = status;
    this.session.updatedAt = new Date().toISOString();
    saveSessionsSoon();
    emit("session.status", { sessionId: this.session.id, status, previous, ...(error ? { error } : {}) });
  }

  private setDone(reason: DoneReason) {
    if (this.session.status === "done") return;
    this.setStatus("done");
    emit("session.done", { sessionId: this.session.id, reason });
  }

  private add(draft: MessageDraft) {
    const message = appendMessage(this.session, draft);
    emit("message", { message });
    if (message.kind === "tool_use" && message.tool) emit("tool_use", { sessionId: this.session.id, messageId: message.id, tool: message.tool });
    return message;
  }

  private updated() {
    this.session.updatedAt = new Date().toISOString();
    saveSessionsSoon();
    emit("session.updated", { session: this.session });
  }

  private flushPartial(suffix = "") {
    const p = this.partial;
    this.partial = undefined;
    if (!p) return;
    const text = p.text.trim();
    if (p.kind === "thinking") {
      if (text) this.add({ role: "assistant", kind: "thinking", text });
    } else if (text) this.add({ role: "assistant", kind: "text", text: `${text}${suffix}` });
  }

  /* ---------- process ---------- */

  private ensureStarted(): Promise<void> {
    if (this.alive && this.conn && !this.conn.exited) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.start().finally(() => (this.starting = undefined));
    }
    return this.starting;
  }

  private async start() {
    this.closing = false;
    const launch = hermesLaunch();
    const conn = new AcpConnection(launch.bin, launch.args, { cwd: this.cwd, env: cleanEnv(launch.env) }, {
      onNotification: (method, params) => {
        if (method === "session/update") this.onUpdate(params?.update);
      },
      onRequest: (method, params) => this.onRequest(method, params),
      onExit: (code, tail) => this.onExit(conn, code, tail),
    });
    this.conn = conn;
    await conn.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agent-hub", version: "0.9" },
    });
    let resumed = false;
    if (this.session.hermesSessionId) {
      this.replaying = true;
      try {
        await conn.request("session/resume", { sessionId: this.session.hermesSessionId, cwd: this.cwd, mcpServers: [] });
        resumed = true;
      } catch {
        /* conversation introuvable : nouvelle session Hermes */
      } finally {
        this.replaying = false;
      }
    }
    if (!resumed) {
      const r = await conn.request("session/new", { cwd: this.cwd, mcpServers: [] });
      const first = !this.session.hermesSessionId;
      this.session.hermesSessionId = r.sessionId;
      if (!first) this.add({ role: "system", kind: "system", text: tr`Conversation Hermes précédente introuvable : nouvelle conversation` });
    }
    if (this.session.model) {
      await this.ensureModel();
      await conn.request("session/set_model", { sessionId: this.session.hermesSessionId, modelId: `lmstudio:${this.session.model}` });
    }
    await this.applyMode();
    if (this.session.reasoning) await this.applyReasoning();
    this.alive = true;
    if (!resumed) this.add({ role: "system", kind: "system", text: `Hermes Agent · ${this.session.model ?? tr`modèle par défaut`} (LM Studio) · ${this.cwd}` });
    this.updated();
  }

  /** v0.13 — modèle chargé par le serveur au contexte maximal (Hermes ne charge plus rien lui-même). */
  private async ensureModel() {
    const { hermesModelConfig } = await import("./engines.js");
    const model = this.session.model ?? hermesModelConfig().defaultModel;
    if (!model) return;
    const { ensureModelLoaded, localModels } = await import("../lmstudio.js");
    const st = await localModels().catch(() => undefined);
    const m = st?.models.find((x) => x.id === model);
    if (!m || m.loaded) return;
    this.add({ role: "system", kind: "system", text: tr`Chargement de ${model} dans LM Studio (contexte maximal)…` });
    try {
      await ensureModelLoaded(model);
      const after = (await localModels()).models.find((x) => x.id === model);
      const ctx = after?.instances[0]?.contextLength;
      this.add({ role: "system", kind: "system", text: tr`${model} chargé${ctx ? ` · contexte ${Math.round(ctx / 1024)}k` : ""}` });
    } catch (e) {
      this.add({ role: "system", kind: "system", text: tr`Chargement de ${model} impossible : ${(e as Error).message}` });
    }
  }

  private async applyMode() {
    if (!this.conn || !this.session.hermesSessionId) return;
    await this.conn.request("session/set_mode", { sessionId: this.session.hermesSessionId, modeId: MODE_MAP[this.session.permissionMode] ?? "default" });
  }

  private async applyReasoning() {
    if (!this.conn || !this.session.hermesSessionId || !this.session.reasoning) return;
    await this.conn.request("session/set_config_option", {
      sessionId: this.session.hermesSessionId,
      configId: "reasoning_effort",
      value: this.session.reasoning,
    });
  }

  /** v0.10 : niveau de réflexion du modèle (vocabulaire LM Studio), appliqué dès la requête suivante. */
  async setReasoning(reasoning: string) {
    this.session.reasoning = reasoning;
    if (this.alive) {
      try {
        await this.applyReasoning();
      } catch (e) {
        throw new ApiError(500, "internal", tr`Réglage refusé par Hermes : ${(e as Error).message}`);
      }
    }
    this.add({ role: "system", kind: "system", text: tr`Réflexion : ${reasoning}` });
    this.updated();
  }

  private onExit(conn: AcpConnection, code: number | null, tail: string) {
    if (this.conn !== conn) return;
    this.alive = false;
    this.turnRunning = false;
    this.denyAllPending("interrupt");
    this.flushPartial(" […]");
    if (this.closing) {
      this.setDone("closed");
    } else if (code !== 0 && this.session.status !== "done") {
      const msg = tr`Hermes s'est arrêté (code ${code ?? "?"})${lastErrorLine(tail) ? ` : ${lastErrorLine(tail)}` : ""}`;
      this.add({ role: "system", kind: "system", text: msg });
      emit("error", { sessionId: this.session.id, code: "sdk_error", message: msg });
      this.setStatus("error", msg);
    } else {
      this.setDone("process_exit");
    }
  }

  /* ---------- flux ACP ---------- */

  private onUpdate(u: any) {
    if (!u || this.replaying) return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const kind = u.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
        const delta = u.content?.type === "text" ? String(u.content.text ?? "") : "";
        if (!delta || this.interrupting) return; // fin de flux après une interruption : ignorée
        this.closeOpenTools();
        if (this.partial && this.partial.kind !== kind) this.flushPartial();
        if (!this.partial) this.partial = { kind, streamId: randomUUID(), text: "" };
        this.partial.text += delta;
        emit("message.delta", { sessionId: this.session.id, streamId: this.partial.streamId, kind, delta });
        return;
      }
      case "tool_call": {
        if (this.interrupting) return;
        this.flushPartial();
        this.closeOpenTools();
        const id = String(u.toolCallId ?? randomUUID());
        if (this.tools.has(id)) return;
        const name = toolName(u);
        this.tools.set(id, { name, done: false });
        const input = toolInput(u);
        this.add({ role: "assistant", kind: "tool_use", tool: { toolUseId: id, name, input, summary: String(u.title || name).slice(0, 200) } });
        if (u.status === "completed" || u.status === "failed") this.toolDone(id, u);
        return;
      }
      case "tool_call_update": {
        const id = String(u.toolCallId ?? "");
        if (u.status === "completed" || u.status === "failed") this.toolDone(id, u);
        return;
      }
      case "usage_update": {
        if (typeof u.used === "number" && typeof u.size === "number") {
          this.session.context = { usedTokens: u.used, sizeTokens: u.size };
          this.updated();
        }
        return;
      }
      case "plan": {
        const entries = Array.isArray(u.entries) ? u.entries : [];
        if (!entries.length) return;
        const mark = (s: string) => (s === "completed" ? "✓" : s === "in_progress" ? "→" : "·");
        this.flushPartial();
        this.add({ role: "system", kind: "system", text: tr`Plan :\n${entries.map((e: any) => `${mark(e.status)} ${e.content}`).join("\n")}` });
        return;
      }
      default:
        return;
    }
  }

  /** Hermes n'envoie pas toujours la fin d'un outil (read, write…) : fermé dès que le modèle reprend la main. */
  private closeOpenTools() {
    for (const [id, t] of this.tools) if (!t.done) this.toolDone(id, { status: "completed", content: [] });
  }

  private toolDone(id: string, u: any) {
    const t = this.tools.get(id);
    if (!t || t.done) return;
    t.done = true;
    const full = contentText(u.content) || (u.rawOutput != null ? (typeof u.rawOutput === "string" ? u.rawOutput : JSON.stringify(u.rawOutput)) : "");
    this.add({
      role: "tool",
      kind: "tool_result",
      toolResult: { toolUseId: id, isError: u.status === "failed", content: full.slice(0, MAX_RESULT_CHARS), truncated: full.length > MAX_RESULT_CHARS },
    });
    if (this.tools.size > 500) this.tools.delete(this.tools.keys().next().value!);
  }

  private async onRequest(method: string, params: any): Promise<any> {
    if (method !== "session/request_permission") throw new Error(tr`Méthode non gérée : ${method}`);
    const options: { optionId: string; kind: string }[] = Array.isArray(params?.options) ? params.options : [];
    const allowOnce = options.find((o) => o.kind === "allow_once")?.optionId;
    const allowSession = options.find((o) => o.optionId === "allow_session")?.optionId ?? options.find((o) => o.kind === "allow_always")?.optionId;
    if (this.session.permissionMode === "bypassPermissions") {
      return { outcome: { outcome: "selected", optionId: allowSession ?? allowOnce ?? options[0]?.optionId } };
    }
    this.flushPartial();
    const tc = params?.toolCall ?? {};
    const input = toolInput(tc);
    const requestId = randomUUID();
    const isEdit = tc.kind === "edit";
    const req: PendingRequest = {
      requestId,
      sessionId: this.session.id,
      kind: "permission",
      toolName: typeof tc.rawInput?.tool === "string" ? tc.rawInput.tool : isEdit ? "write_file" : "terminal",
      toolUseId: tc.toolCallId,
      input,
      title: isEdit
        ? tr`Hermes veut modifier : ${input.file_path ?? String(tc.title ?? "").replace(/^Approve edit:\s*/, "")}`
        : tr`Hermes veut exécuter : ${input.command ?? tc.title ?? tr`une commande`}`,
      description: !isEdit && typeof tc.rawInput?.description === "string" ? tc.rawInput.description : undefined,
      decisionReason: isEdit ? undefined : tr`Commande jugée sensible par Hermes`,
      canRemember: !!allowSession,
      createdAt: new Date().toISOString(),
    };
    return new Promise((resolve) => {
      const p: Pending = { req, options, resolve };
      // Hermes refuse tout seul au bout de 60 s : fermer la demande côté hub juste avant.
      p.timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.add({ role: "system", kind: "system", text: tr`Pas de réponse en 60 s : Hermes a refusé l'action` });
        this.settle(requestId, { outcome: "cancelled" }, "deny", "interrupt");
      }, 58_000);
      this.pending.set(requestId, p);
      this.session.pendingRequests.push(req);
      emit("permission.request", { request: req });
      this.setStatus("waiting_permission");
    });
  }

  private settle(requestId: string, outcome: any, decision: "allow" | "deny", by: ResolvedBy) {
    const p = this.pending.get(requestId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(requestId);
    this.session.pendingRequests = this.session.pendingRequests.filter((r) => r.requestId !== requestId);
    emit("permission.resolved", { sessionId: this.session.id, requestId, decision, by });
    p.resolve({ outcome });
    if (this.pending.size === 0 && this.turnRunning && this.session.status === "waiting_permission") this.setStatus("running");
  }

  private denyAllPending(by: ResolvedBy) {
    for (const id of [...this.pending.keys()]) this.settle(id, { outcome: "cancelled" }, "deny", by);
  }

  resolveRequest(requestId: string, body: DecisionBody): PendingRequest {
    const p = this.pending.get(requestId);
    if (!p) throw new ApiError(404, "not_found", tr`Demande inconnue ou déjà tranchée`);
    if (body.decision !== "allow" && body.decision !== "deny") throw new ApiError(400, "bad_request", tr`decision doit valoir "allow" ou "deny"`);
    const find = (pred: (o: { optionId: string; kind: string }) => boolean) => p.options.find(pred)?.optionId;
    let optionId: string | undefined;
    if (body.decision === "allow") {
      optionId = body.remember ? (find((o) => o.optionId === "allow_session") ?? find((o) => o.kind === "allow_always")) : undefined;
      optionId ??= find((o) => o.kind === "allow_once") ?? find((o) => o.kind.startsWith("allow"));
    } else {
      optionId = find((o) => o.kind === "reject_once") ?? find((o) => o.kind.startsWith("reject"));
    }
    this.settle(requestId, optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" }, body.decision, "hub");
    if (body.decision === "deny" && body.interrupt) void this.interrupt();
    return p.req;
  }

  /* ---------- tours ---------- */

  async send(text: string, images: SavedImage[] = []): Promise<{ queued: boolean }> {
    const t = text.trim();
    if (!t && !images.length) throw new ApiError(400, "bad_request", tr`text vide`);
    const busy = this.draining;
    this.add({ role: "user", kind: "text", text: t, ...(images.length ? { images: images.map((i) => ({ mediaType: i.mediaType, path: i.path })) } : {}) });
    this.queue.push({ text: t, images });
    if (this.session.status !== "waiting_permission") this.setStatus("running");
    if (!busy) void this.runQueue();
    return { queued: busy };
  }

  private async runQueue() {
    if (this.draining) return;
    this.draining = true;
    try {
      await this.drain();
    } finally {
      this.draining = false;
    }
  }

  private async drain() {
    try {
      await this.ensureStarted();
    } catch (e) {
      const msg = tr`Démarrage de Hermes impossible : ${(e as Error).message}`;
      this.queue = [];
      this.add({ role: "system", kind: "system", text: msg });
      this.setStatus("error", msg);
      this.conn?.kill();
      return;
    }
    while (this.queue.length && this.alive) {
      const next = this.queue.shift()!;
      await this.runTurn(next.text, next.images);
    }
  }

  private async runTurn(text: string, images: SavedImage[]) {
    const prompt: any[] = [
      ...images.map((i) => ({ type: "image", mimeType: i.mediaType, data: i.data })),
      ...(text ? [{ type: "text", text }] : []),
    ];
    this.turnRunning = true;
    this.interrupting = false;
    this.turnStartedAt = Date.now();
    if (this.session.status !== "waiting_permission") this.setStatus("running");
    await this.ensureModel(); // éjecté entre deux tours (TTL, page Mac) : rechargé au maximum, pas à 64 000
    let stopReason = "end_turn";
    let failure: string | undefined;
    try {
      const r = await this.conn!.request("session/prompt", { sessionId: this.session.hermesSessionId, prompt });
      stopReason = String(r?.stopReason ?? "end_turn");
    } catch (e) {
      failure = (e as Error).message;
    }
    this.turnRunning = false;
    if (!this.alive && !failure) return;
    const interrupted = this.interrupting || stopReason === "cancelled";
    if (this.interrupting) this.partial = undefined; // déjà sauvé par interrupt()
    else this.flushPartial(interrupted ? " […]" : "");
    this.closeOpenTools();
    if (!this.alive) return; // onExit s'occupe du statut
    const subtype = failure ? "error_during_execution" : interrupted ? "interrupted" : stopReason === "end_turn" ? "success" : stopReason;
    this.add({ role: "system", kind: "result", result: { subtype, durationMs: Date.now() - this.turnStartedAt, costUsd: 0, numTurns: 1 } });
    this.session.stats.turns += 1;
    this.updated();
    if (this.queue.length) return;
    if (failure) {
      this.add({ role: "system", kind: "system", text: tr`Erreur Hermes : ${failure}` });
      this.setStatus("error", failure);
    } else if (stopReason === "refusal") {
      this.setStatus("error", tr`Le modèle a refusé de répondre`);
    } else {
      if (this.session.model) markWarm(this.session.model, this.session.reasoning);
      this.setStatus("waiting_input");
    }
  }

  async interrupt() {
    if (!this.alive || !this.conn) return;
    if (!this.turnRunning && !this.pending.size) return;
    this.interrupting = true;
    this.queue = [];
    this.denyAllPending("interrupt");
    this.conn.notify("session/cancel", { sessionId: this.session.hermesSessionId });
    this.flushPartial(" […]");
    this.add({ role: "system", kind: "system", text: tr`Interrompu par l'utilisateur` });
    this.setStatus("waiting_input");
  }

  async setPermissionMode(mode: PermissionMode) {
    if (!HERMES_MODES.includes(mode)) {
      throw new ApiError(400, "bad_request", tr`Mode non disponible pour Hermes (attendu : ${HERMES_MODES.join(", ")})`);
    }
    this.session.permissionMode = mode;
    if (this.alive) {
      try {
        await this.applyMode();
      } catch (e) {
        throw new ApiError(500, "internal", tr`Changement de mode refusé par Hermes : ${(e as Error).message}`);
      }
    }
    if (mode === "bypassPermissions") {
      for (const p of [...this.pending.values()]) {
        const opt = p.options.find((o) => o.optionId === "allow_session")?.optionId ?? p.options.find((o) => o.kind === "allow_once")?.optionId;
        if (opt) this.settle(p.req.requestId, { outcome: "selected", optionId: opt }, "allow", "hub");
      }
    }
    this.add({ role: "system", kind: "system", text: tr`Mode de permission : ${mode}` });
    this.updated();
  }

  async setModel(model: string) {
    const { hermesEngine } = await import("./engines.js");
    const m = (await hermesEngine()).models?.find((x) => x.id === model);
    if (!m) throw new ApiError(400, "bad_request", tr`Modèle LM Studio inconnu : ${model}`);
    if (this.alive && this.conn) {
      try {
        const { ensureModelLoaded } = await import("../lmstudio.js");
        void ensureModelLoaded(model).catch(() => {}); // en fond : le prochain tour attendra si besoin
        await this.conn.request("session/set_model", { sessionId: this.session.hermesSessionId, modelId: `lmstudio:${model}` });
      } catch (e) {
        throw new ApiError(500, "internal", tr`Changement de modèle refusé par Hermes : ${(e as Error).message}`);
      }
    }
    this.session.model = model;
    if (this.session.reasoning && !m.reasoningOptions?.includes(this.session.reasoning)) delete this.session.reasoning;
    this.add({ role: "system", kind: "system", text: tr`Modèle : ${model}${m.loaded ? "" : tr` (pas encore chargé dans LM Studio : le prochain message attendra le chargement)`}` });
    this.updated();
  }

  async close() {
    this.queue = [];
    if (!this.alive || !this.conn) {
      this.conn?.kill();
      this.setDone("closed");
      return;
    }
    this.closing = true;
    this.denyAllPending("interrupt");
    this.conn.kill();
    for (let i = 0; i < 80 && this.session.status !== "done"; i++) await new Promise((r) => setTimeout(r, 50));
    if (this.session.status !== "done") this.setDone("closed");
  }
}
