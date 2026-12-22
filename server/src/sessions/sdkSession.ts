import { randomUUID } from "node:crypto";
import {
  query,
  type CanUseTool,
  type HookCallbackMatcher,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { env, loadConfig } from "../config.js";
import { emit } from "../bus.js";
import { appendMessage, saveSessionsSoon } from "../store.js";
import {
  ApiError,
  type DoneReason,
  type EffortLevel,
  type MessageDraft,
  type PendingRequest,
  type PermissionMode,
  type Question,
  type ResolvedBy,
  type Session,
  type SessionStatus,
} from "../types.js";
import { AsyncQueue } from "./asyncQueue.js";
import { fromAssistant, fromResult, fromUser, toolSummary } from "./normalize.js";
import type { SavedImage } from "../uploads.js";
import { tr } from "../i18n.js";

export type DecisionBody = {
  decision: "allow" | "deny";
  message?: string;
  remember?: boolean;
  interrupt?: boolean;
  answers?: Record<string, string>;
};

type Pending = {
  req: PendingRequest;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  resolve: (r: PermissionResult) => void;
};

/** Interface commune aux sessions SDK et tmux. */
export interface SessionDriver {
  readonly session: Session;
  send(text: string, images?: SavedImage[]): Promise<{ queued: boolean }>;
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  /** v0.9 : changer de modèle / d'effort en cours de session (absent = non pris en charge → 501). */
  setModel?(model: string): Promise<void>;
  setEffort?(effort: EffortLevel): Promise<void>;
  setReasoning?(reasoning: string): Promise<void>;
  close(): Promise<void>;
  resolveRequest(requestId: string, body: DecisionBody): PendingRequest;
}

/** Une session Claude Code pilotée par le Claude Agent SDK (mode streaming input). */
export class SdkSession implements SessionDriver {
  private queue?: AsyncQueue<SDKUserMessage>;
  private q?: Query;
  private alive = false;
  private closing = false;
  private interrupting = false;
  private pending = new Map<string, Pending>();
  private streamMsgId = "";
  /** Texte streamé (deltas) pas encore confirmé par un message final : sauvé si interruption. */
  private partial = new Map<string, string>();
  /** Textes partiels déjà sauvés à l'interruption : le message final identique du SDK est ignoré. */
  private flushed = new Set<string>();
  private announcedInit = false;

  constructor(
    public readonly session: Session,
    private readonly cwd: string,
  ) {}

  /* ---------- statut ---------- */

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

  /** toolUseId → outil, pour décrire une action bloquée automatiquement. */
  private toolUses = new Map<string, { name: string; input: Record<string, unknown> }>();

  private add(draft: MessageDraft) {
    const message = appendMessage(this.session, draft);
    if (message.kind === "tool_use" && message.tool) {
      this.toolUses.set(message.tool.toolUseId, { name: message.tool.name, input: message.tool.input ?? {} });
      if (this.toolUses.size > 200) this.toolUses.delete(this.toolUses.keys().next().value!);
    }
    emit("message", { message });
    if (message.kind === "tool_use" && message.tool) {
      emit("tool_use", { sessionId: this.session.id, messageId: message.id, tool: message.tool });
    }
    return message;
  }

  private updated() {
    this.session.updatedAt = new Date().toISOString();
    saveSessionsSoon();
    emit("session.updated", { session: this.session });
  }

  /* ---------- cycle de vie du process ---------- */

  private start() {
    this.queue = new AsyncQueue<SDKUserMessage>();
    this.closing = false;
    this.interrupting = false;
    const alwaysAsk = loadConfig().alwaysAsk;
    this.q = query({
      prompt: this.queue,
      options: {
        cwd: this.cwd,
        // Toujours explicite : sans ça le SDK peut démarrer en mode "auto" et ne jamais demander au hub.
        permissionMode: this.session.permissionMode,
        model: this.session.model,
        ...(this.session.effort ? { effort: this.session.effort } : {}),
        canUseTool: this.canUseTool,
        hooks: alwaysAsk.length ? { PreToolUse: [alwaysAskHook(alwaysAsk)] } : undefined,
        includePartialMessages: true,
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code" },
        resume: this.session.claudeSessionId,
        pathToClaudeCodeExecutable: env.claudePath,
        // Les hooks tmux ignorent les sessions SDK (même si le serveur tourne lui-même dans tmux).
        env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined, AGENT_HUB_SDK: "1" },
        stderr: (data: string) => {
          if (process.env.DEBUG_CLAUDE) process.stderr.write(`[claude ${this.session.id.slice(0, 8)}] ${data}`);
        },
      },
    });
    this.alive = true;
    void this.loop(this.q);
  }

  private async loop(q: Query) {
    let failed: string | undefined;
    try {
      for await (const m of q) this.handle(m);
    } catch (e) {
      failed = (e as Error).message ?? String(e);
    }
    if (this.q !== q) return; // remplacé par un redémarrage
    this.alive = false;
    this.denyAllPending("interrupt", tr`Session terminée`);
    if (this.closing) {
      this.setDone("closed");
    } else if (failed) {
      console.error(`[session ${this.session.id}] ${failed}`);
      this.add({ role: "system", kind: "system", text: tr`Erreur : ${failed}` });
      emit("error", { sessionId: this.session.id, code: "sdk_error", message: failed });
      this.setStatus("error", failed);
    } else {
      this.setDone("process_exit");
    }
  }

  private handle(m: SDKMessage) {
    switch (m.type) {
      case "system": {
        if (m.subtype === "init") {
          const changed = this.session.claudeSessionId !== m.session_id || this.session.model !== m.model;
          this.session.claudeSessionId = m.session_id;
          this.session.model = m.model;
          if (!this.announcedInit) {
            this.announcedInit = true;
            this.add({ role: "system", kind: "system", text: `Session Claude Code ${m.claude_code_version} · ${m.model} · ${m.cwd}` });
          }
          if (changed) this.updated();
        } else if (m.subtype === "compact_boundary") {
          this.add({ role: "system", kind: "system", text: tr`Contexte compacté` });
        } else if ((m.subtype as string) === "permission_denied") {
          // Action refusée sans demande (classifieur du mode auto, règle deny…) : le dire clairement au hub.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const d = m as any;
          if (d.agent_id) return;
          const t = this.toolUses.get(d.tool_use_id);
          const what = t ? toolSummary(t.name, t.input) : String(d.tool_name ?? tr`un outil`);
          const why =
            d.decision_reason_type === "classifier" ? tr`par le mode auto` : d.decision_reason_type === "rule" ? tr`par une règle de permission` : tr`automatiquement`;
          this.add({ role: "system", kind: "system", text: tr`Action bloquée ${why} : ${what}` });
        }
        return;
      }
      case "stream_event": {
        if (m.parent_tool_use_id) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ev = m.event as any;
        if (ev.type === "message_start") this.streamMsgId = ev.message?.id ?? randomUUID();
        else if (ev.type === "content_block_delta") {
          const streamId = `${this.streamMsgId}:${ev.index}`;
          if (ev.delta?.type === "text_delta" && ev.delta.text) {
            this.partial.set(streamId, (this.partial.get(streamId) ?? "") + ev.delta.text);
            emit("message.delta", { sessionId: this.session.id, streamId, kind: "text", delta: ev.delta.text });
          } else if (ev.delta?.type === "thinking_delta" && ev.delta.thinking) {
            emit("message.delta", { sessionId: this.session.id, streamId, kind: "thinking", delta: ev.delta.thinking });
          }
        }
        return;
      }
      case "assistant":
        if (!m.parent_tool_use_id) this.partial.clear();
        for (const d of fromAssistant(m)) {
          if (d.kind === "text" && d.text && this.flushed.has(d.text.trim())) {
            this.flushed.delete(d.text.trim());
            continue;
          }
          this.add(d);
        }
        return;
      case "user":
        for (const d of fromUser(m)) this.add(d);
        return;
      case "result": {
        const interrupted = this.interrupting;
        this.interrupting = false;
        this.add(fromResult(m, interrupted));
        this.session.stats.turns += 1;
        this.session.stats.costUsd = m.total_cost_usd ?? this.session.stats.costUsd;
        this.updated();
        this.flushed.clear();
        if (this.queue && this.queue.size > 0) return; // un prompt en file va démarrer le tour suivant
        if (m.subtype === "success" || interrupted) {
          this.setStatus("waiting_input");
        } else {
          const errors = "errors" in m && Array.isArray(m.errors) ? m.errors.join(" ; ") : "";
          this.setStatus("error", `${m.subtype}${errors ? ` : ${errors}` : ""}`);
        }
        return;
      }
      default:
        return;
    }
  }

  /* ---------- actions ---------- */

  async send(text: string, images: SavedImage[] = []): Promise<{ queued: boolean }> {
    const t = text.trim();
    if (!t && !images.length) throw new ApiError(400, "bad_request", tr`text vide`);
    const busy = this.alive && (this.session.status === "running" || this.session.status === "waiting_permission");
    this.add({
      role: "user",
      kind: "text",
      text: t,
      ...(images.length ? { images: images.map((i) => ({ mediaType: i.mediaType, path: i.path })) } : {}),
    });
    if (!this.alive) this.start();
    const content = images.length
      ? [
          ...images.map((i) => ({
            type: "image" as const,
            source: { type: "base64" as const, media_type: i.mediaType as "image/png" | "image/jpeg" | "image/webp", data: i.data },
          })),
          ...(t ? [{ type: "text" as const, text: t }] : []),
        ]
      : t;
    this.queue!.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    if (this.session.status !== "waiting_permission") this.setStatus("running");
    return { queued: busy };
  }

  /** Change le mode de permission ; appliqué tout de suite si le process tourne, sinon au prochain démarrage. */
  async setPermissionMode(mode: PermissionMode) {
    if (this.alive && this.q) {
      try {
        await this.q.setPermissionMode(mode);
      } catch (e) {
        throw new ApiError(500, "internal", tr`Changement de mode refusé par Claude Code : ${(e as Error).message}`);
      }
    }
    this.session.permissionMode = mode;
    this.add({ role: "system", kind: "system", text: tr`Mode de permission : ${mode}` });
    this.updated();
  }

  async setModel(model: string) {
    if (this.alive && this.q) {
      try {
        await this.q.setModel(model);
      } catch (e) {
        throw new ApiError(400, "bad_request", tr`Modèle refusé par Claude Code : ${(e as Error).message}`);
      }
    }
    this.session.model = model;
    this.add({ role: "system", kind: "system", text: tr`Modèle : ${model}` });
    this.updated();
  }

  async setEffort(effort: EffortLevel) {
    if (this.alive && this.q) {
      try {
        await this.q.applyFlagSettings({ effortLevel: effort });
      } catch (e) {
        throw new ApiError(400, "bad_request", tr`Effort refusé par Claude Code : ${(e as Error).message}`);
      }
    }
    this.session.effort = effort;
    this.add({ role: "system", kind: "system", text: tr`Effort : ${effort}` });
    this.updated();
  }

  async interrupt() {
    if (!this.alive || !this.q) return;
    const st = this.session.status;
    if (st !== "running" && st !== "waiting_permission" && !(st === "waiting_input" && this.pending.size)) return;
    this.interrupting = true;
    this.denyAllPending("interrupt", tr`Interrompu depuis le hub`);
    try {
      await this.q.interrupt();
    } catch (e) {
      console.error(`[session ${this.session.id}] interrupt: ${(e as Error).message}`);
    }
    this.flushPartial();
    this.add({ role: "system", kind: "system", text: tr`Interrompu par l'utilisateur` });
    this.setStatus("waiting_input");
  }

  private flushPartial() {
    for (const text of this.partial.values()) {
      if (text.trim()) {
        this.flushed.add(text.trim());
        this.add({ role: "assistant", kind: "text", text: `${text} […]` });
      }
    }
    this.partial.clear();
  }

  async close() {
    if (!this.alive) {
      this.setDone("closed");
      return;
    }
    this.closing = true;
    this.denyAllPending("interrupt", tr`Session fermée`);
    this.queue?.end();
    try {
      this.q?.close();
    } catch {
      /* déjà fermé */
    }
    // loop() passera la session en done/closed ; on l'attend (au plus 3 s) pour que DELETE renvoie "done".
    for (let i = 0; i < 60 && this.session.status !== "done"; i++) await new Promise((r) => setTimeout(r, 50));
    if (this.session.status !== "done") this.setDone("closed");
  }

  /* ---------- permissions ---------- */

  private canUseTool: CanUseTool = (toolName, input, opts) => {
    const isQuestion = toolName === "AskUserQuestion";
    const requestId = randomUUID();
    const req: PendingRequest = {
      requestId,
      sessionId: this.session.id,
      kind: isQuestion ? "question" : "permission",
      toolName,
      toolUseId: opts.toolUseID,
      input,
      title: opts.title ?? (isQuestion ? tr`Claude te pose une question` : tr`Claude veut utiliser ${toolSummary(toolName, input)}`),
      description: opts.description,
      decisionReason: opts.decisionReason,
      blockedPath: opts.blockedPath,
      canRemember: !isQuestion && !!opts.suggestions?.length,
      questions: isQuestion ? normalizeQuestions(input.questions) : undefined,
      createdAt: new Date().toISOString(),
    };
    return new Promise<PermissionResult>((resolve) => {
      this.pending.set(requestId, { req, input, suggestions: opts.suggestions, resolve });
      this.session.pendingRequests.push(req);
      emit("permission.request", { request: req });
      this.setStatus(isQuestion ? "waiting_input" : "waiting_permission");
      opts.signal.addEventListener("abort", () =>
        this.settle(requestId, { behavior: "deny", message: "Annulé" }, "deny", "interrupt"),
      );
    });
  };

  private settle(requestId: string, result: PermissionResult, decision: "allow" | "deny", by: ResolvedBy) {
    const p = this.pending.get(requestId);
    if (!p) return;
    this.pending.delete(requestId);
    this.session.pendingRequests = this.session.pendingRequests.filter((r) => r.requestId !== requestId);
    emit("permission.resolved", { sessionId: this.session.id, requestId, decision, by });
    p.resolve(result);
    if (by === "hub" && this.pending.size === 0 && this.alive) {
      if (this.session.status === "waiting_permission" || this.session.status === "waiting_input") this.setStatus("running");
    } else if (this.pending.size > 0) {
      const next = [...this.pending.values()][0].req;
      this.setStatus(next.kind === "question" ? "waiting_input" : "waiting_permission");
    }
  }

  private denyAllPending(by: ResolvedBy, message: string) {
    for (const id of [...this.pending.keys()]) this.settle(id, { behavior: "deny", message }, "deny", by);
  }

  resolveRequest(requestId: string, body: DecisionBody): PendingRequest {
    const p = this.pending.get(requestId);
    if (!p) {
      throw new ApiError(404, "not_found", tr`Demande inconnue ou déjà tranchée`);
    }
    if (body.decision !== "allow" && body.decision !== "deny") {
      throw new ApiError(400, "bad_request", tr`decision doit valoir "allow" ou "deny"`);
    }
    let result: PermissionResult;
    if (body.decision === "deny") {
      result = { behavior: "deny", message: body.message?.trim() || tr`Refusé depuis le hub`, interrupt: !!body.interrupt };
    } else if (p.req.kind === "question") {
      if (!body.answers || typeof body.answers !== "object") {
        throw new ApiError(400, "bad_request", tr`answers requis pour répondre à une question`);
      }
      result = { behavior: "allow", updatedInput: { ...p.input, answers: body.answers } };
    } else {
      result = {
        behavior: "allow",
        updatedInput: p.input,
        ...(body.remember && p.suggestions?.length ? { updatedPermissions: p.suggestions } : {}),
      };
    }
    this.settle(requestId, result, body.decision, "hub");
    if (body.decision === "deny" && body.interrupt) {
      this.interrupting = true;
      void this.q?.interrupt().catch(() => {});
    }
    return p.req;
  }
}

/** Hook PreToolUse qui force une demande ("ask") pour les outils listés, malgré les règles allow. */
function alwaysAskHook(tools: string[]): HookCallbackMatcher {
  const all = tools.includes("*");
  return {
    hooks: [
      async (input) => {
        const name = "tool_name" in input ? String(input.tool_name) : "";
        if (name === "AskUserQuestion" || !(all || tools.includes(name))) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "ask",
            permissionDecisionReason: "agent-hub : alwaysAsk",
          },
        };
      },
    ],
  };
}

function normalizeQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) return [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return raw.map((q: any) => ({
    question: String(q?.question ?? ""),
    header: String(q?.header ?? ""),
    multiSelect: !!q?.multiSelect,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options: Array.isArray(q?.options)
      ? q.options.map((o: any) => ({ label: String(o?.label ?? ""), description: String(o?.description ?? ""), ...(o?.preview ? { preview: String(o.preview) } : {}) }))
      : [],
  }));
}
