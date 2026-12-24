import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { emit } from "../bus.js";
import { HUB_HOME } from "../platform.js";
import { restoreClaudeDefaults, snapshotClaudeDefaults } from "./claudeDefaults.js";
import { appendMessage, saveSessionsSoon } from "../store.js";
import { toolSummary } from "../sessions/normalize.js";
import type { DecisionBody, SessionDriver } from "../sessions/sdkSession.js";
import { ApiError, type DoneReason, type EffortLevel, type PendingRequest, type ResolvedBy, type Session, type SessionStatus } from "../types.js";
import {
  NAMED_KEYS,
  capturePaneScreen,
  clearInput,
  killTmuxSession,
  paneInfo,
  paneStillRunsClaude,
  capturePane,
  pasteAndSubmit,
  sendKeyList,
  sendKeys,
} from "./tmux.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * État de Claude Code lu sur l'écran du terminal (bas du pane). On ne regarde que le **pied de l'écran**
 * (zone de saisie et barre du dessous) : le texte de la conversation peut citer n'importe quoi.
 * - « esc to interrupt » dans la barre sous la saisie → running ;
 * - zone de saisie (ligne « ❯ » juste sous un trait ───) sans ce texte → waiting_input ;
 * - boîte de dialogue (« Do you want to… », « Esc to cancel », « ❯ 1. Yes ») à la place de la saisie → waiting_permission ;
 * - sinon undefined (écran illisible : on ne touche à rien).
 */
export function screenStatus(screen: string): SessionStatus | undefined {
  const lines = screen.replace(/\s+$/, "").split("\n").slice(-30);
  let box = -1;
  for (let i = lines.length - 1; i > 0 && i >= lines.length - 12; i--) {
    if (/^❯/.test(lines[i]) && /^─{3,}/.test(lines[i - 1])) {
      box = i;
      break;
    }
  }
  const dialogIn = (ls: string[]) => ls.some((l) => /Do you want to |Esc to cancel|^\s*❯\s*1\.\s/.test(l));
  if (box >= 0) {
    const foot = lines.slice(box);
    if (foot.some((l) => /esc to interrupt/i.test(l))) return "running";
    if (!dialogIn(foot)) return "waiting_input";
  }
  // Pas de zone de saisie : boîte de dialogue en bas de l'écran ?
  if (dialogIn(lines.slice(-15))) return "waiting_permission";
  return undefined;
}
/** Marqueurs « fermée depuis le hub » lus par le wrapper zsh (shell/claude-tmux.zsh). */
export const CLOSED_DIR = path.join(HUB_HOME, "closed");
import { imagesMarker, type SavedImage } from "../uploads.js";
import { TranscriptTail, parseEntry } from "./transcript.js";
import { tr } from "../i18n.js";

/** Sessions tmux créées par le hub (POST /api/sessions runIn "terminal") : nom de session tmux "hub-…". */
export const HUB_TMUX_PREFIX = "hub-";

export function tmuxInfo(target: string): { target: string; launchedByHub?: boolean } {
  return target.startsWith(HUB_TMUX_PREFIX) ? { target, launchedByHub: true } : { target };
}

/** Réponse renvoyée au hook PermissionRequest (stdout du hook). */
export type HookDecision = {
  hookSpecificOutput: {
    hookEventName: "PermissionRequest";
    decision: { behavior: "allow"; updatedPermissions?: unknown[] } | { behavior: "deny"; message?: string; interrupt?: boolean };
  };
};

type Held = {
  req: PendingRequest;
  suggestions?: unknown[];
  respond: (d: HookDecision | null) => void;
  timer: NodeJS.Timeout;
};

/**
 * Session Claude Code lancée à la main dans tmux.
 * Messages : transcript .jsonl. Statuts : hooks Claude Code. Prompt : tmux paste-buffer.
 */
export class TmuxSession implements SessionDriver {
  protected tail?: TranscriptTail;
  private held = new Map<string, Held>();

  constructor(
    public readonly session: Session,
    public paneId: string,
  ) {}

  get claudeSessionId() {
    return this.session.claudeSessionId!;
  }

  /* ---------- transcript ---------- */

  attachTranscript(file: string) {
    if (this.tail?.file === file) return;
    this.tail?.stop();
    this.tail = new TranscriptTail(file, (entry, initial) => this.onEntry(entry, initial));
    this.tail.start();
  }

  pokeTranscript() {
    this.tail?.poke();
  }

  /** Reprend le suivi du transcript après un setDone (sans relire l'historique). */
  resumeTail() {
    this.tail?.resume();
  }

  private lastEntry: { type?: string; stopReason?: string; interrupted?: boolean } = {};

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected onEntry(entry: any, initial: boolean) {
    for (const ev of parseEntry(entry)) {
      if (ev.type === "title") {
        if (this.session.title !== ev.title) {
          this.session.title = ev.title.slice(0, 80);
          if (!initial) this.updated();
        }
      } else if (ev.type === "model") {
        if (this.session.model !== ev.model) {
          this.session.model = ev.model;
          if (!initial) this.updated();
        }
      } else {
        for (const d of ev.drafts) {
          const message = appendMessage(this.session, d, false);
          if (!initial) {
            emit("message", { message });
            if (message.kind === "tool_use" && message.tool) {
              emit("tool_use", { sessionId: this.session.id, messageId: message.id, tool: message.tool });
            }
          }
          // Interruption faite dans le terminal (Échap) : aucun hook Stop n'est envoyé.
          if (!initial && message.kind === "system" && message.text?.startsWith("[Request interrupted")) {
            this.releaseAll("terminal");
            this.setStatus("waiting_input");
          }
          if (message.role === "user" && message.kind === "text" && /^\((tmux|terminal)\)/.test(this.session.title)) {
            this.session.title = (message.text ?? "").replace(/\s+/g, " ").slice(0, 60) || tr`Image jointe`;
            if (!initial) this.updated();
          }
        }
        const last = ev.drafts.at(-1);
        this.lastEntry = {
          type: entry.type,
          stopReason: entry.message?.stop_reason ?? undefined,
          interrupted: last?.kind === "system" && !!last.text?.startsWith("[Request interrupted"),
        };
      }
    }
  }

  /** Statut estimé depuis le transcript (quand aucun hook n'a encore parlé). */
  inferStatusFromTranscript(): SessionStatus {
    const { type, stopReason, interrupted } = this.lastEntry;
    if (interrupted) return "waiting_input";
    if (type === "assistant" && (stopReason === "end_turn" || stopReason === "stop_sequence")) return "waiting_input";
    if (!type) return "waiting_input";
    return "running";
  }

  /* ---------- statut ---------- */

  setStatus(status: SessionStatus, error?: string) {
    const previous = this.session.status;
    this.session.error = status === "error" ? error : undefined;
    if (previous === status) return;
    this.session.status = status;
    this.session.updatedAt = new Date().toISOString();
    saveSessionsSoon();
    emit("session.status", { sessionId: this.session.id, status, previous, ...(error ? { error } : {}) });
  }

  /** Appelé quand une session se termine (monitor.ts : fermeture des fenêtres Terminal mortes). */
  static onDone?: (s: TmuxSession) => void;
  /** Appelé avant une fermeture depuis le hub (relevé des onglets Terminal attachés). */
  static onBeforeClose?: () => Promise<void>;

  setDone(reason: DoneReason) {
    this.releaseAll("terminal");
    this.tail?.poke();
    this.tail?.stop();
    if (this.session.status === "done") return;
    this.setStatus("done");
    emit("session.done", { sessionId: this.session.id, reason });
    if (this.session.source === "tmux") TmuxSession.onDone?.(this);
  }

  /** Une session "done" dont le pane refait tourner la même conversation (claude --resume). */
  revive(paneId: string, target: string) {
    this.paneId = paneId;
    this.session.tmux = tmuxInfo(target);
    this.tail?.resume();
    if (this.session.status === "done") this.setStatus(this.inferStatusFromTranscript());
  }

  protected updated() {
    this.session.updatedAt = new Date().toISOString();
    saveSessionsSoon();
    emit("session.updated", { session: this.session });
  }

  updateTarget(target: string) {
    if (this.session.tmux?.target !== target) {
      this.session.tmux = tmuxInfo(target);
      this.updated();
    }
  }

  /* ---------- hooks ---------- */

  /** Hook PermissionRequest : met la demande en attente du hub, au plus waitSec secondes. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  holdPermission(input: any, waitSec: number): Promise<HookDecision | null> {
    const toolName = String(input.tool_name ?? "outil");
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    if (toolName === "AskUserQuestion" || waitSec <= 0) {
      this.setStatus(toolName === "AskUserQuestion" ? "waiting_input" : "waiting_permission");
      return Promise.resolve(null);
    }
    const req: PendingRequest = {
      requestId: randomUUID(),
      sessionId: this.session.id,
      kind: "permission",
      toolName,
      input: toolInput,
      title: tr`Claude veut utiliser ${toolSummary(toolName, toolInput)}`,
      canRemember: Array.isArray(input.permission_suggestions) && input.permission_suggestions.length > 0,
      createdAt: new Date().toISOString(),
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // Délai dépassé : la boîte de dialogue normale s'affiche dans le terminal.
        this.release(req.requestId, null, "deny", "terminal");
        this.setStatus("waiting_permission");
      }, waitSec * 1000);
      this.held.set(req.requestId, { req, suggestions: input.permission_suggestions, respond: resolve, timer });
      this.session.pendingRequests.push(req);
      emit("permission.request", { request: req });
      this.setStatus("waiting_permission");
    });
  }

  /** Écarts successifs écran ≠ statut (scan périodique : on corrige au 2e). */
  private screenMismatch = 0;

  /**
   * Corrige le statut d'après l'écran du terminal, pour les cas sans hook : demande de permission tranchée
   * par Échap (Claude Code n'envoie pas Stop), tour arrêté par une coupure ou un filtre de sécurité…
   * `immediate` (après des touches du hub, avant un envoi) : un seul relevé suffit ; sinon il en faut deux.
   */
  async reconcile(immediate = false): Promise<void> {
    const st = this.session.status;
    if (st === "done" || st === "error" || this.held.size) {
      this.screenMismatch = 0;
      return;
    }
    const seen = screenStatus(await capturePane(this.paneId, 30));
    if (!seen || seen === this.session.status || this.held.size) {
      this.screenMismatch = 0;
      return;
    }
    // Quitter « running » d'après l'écran demande plus de relevés (le spinner peut disparaître un instant).
    if (!immediate && ++this.screenMismatch < (st === "running" ? 3 : 2)) return;
    this.screenMismatch = 0;
    this.setStatus(seen);
  }

  /** Relevés de l'écran juste après une action dans le terminal (touches, Échap). */
  private reconcileSoon() {
    for (const ms of [800, 2500, 6000]) setTimeout(() => void this.reconcile(true).catch(() => {}), ms);
  }

  private release(requestId: string, decision: HookDecision | null, label: "allow" | "deny", by: ResolvedBy) {
    const h = this.held.get(requestId);
    if (!h) return;
    clearTimeout(h.timer);
    this.held.delete(requestId);
    this.session.pendingRequests = this.session.pendingRequests.filter((r) => r.requestId !== requestId);
    emit("permission.resolved", { sessionId: this.session.id, requestId, decision: label, by });
    h.respond(decision);
  }

  /** Le hook a été abandonné (requête HTTP coupée : réponse donnée dans le terminal, ou Claude arrêté). */
  abandon(requestId: string) {
    if (!this.held.has(requestId)) return;
    this.release(requestId, null, "deny", "terminal");
    if (this.held.size === 0 && this.session.status === "waiting_permission") this.setStatus("running");
  }

  releaseAll(by: ResolvedBy) {
    for (const id of [...this.held.keys()]) this.release(id, null, "deny", by);
  }

  /** Requête en attente pour cette requête HTTP de hook (pour détecter une coupure). */
  lastHeldId(): string | undefined {
    return [...this.held.keys()].at(-1);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onHookEvent(event: string, input: any) {
    this.tail?.poke();
    switch (event) {
      case "SessionStart":
        if (this.session.status === "done") this.setStatus("waiting_input");
        break;
      case "UserPromptSubmit":
        this.setStatus("running");
        break;
      case "PostToolUse":
      case "PostToolUseFailure":
        // Si une demande expirée a été tranchée dans le terminal, l'outil vient de s'exécuter.
        if (this.held.size === 0) this.setStatus("running");
        break;
      case "Notification":
        if (input.notification_type === "permission_prompt") this.setStatus("waiting_permission");
        else if (input.notification_type === "idle_prompt") this.setStatus("waiting_input");
        break;
      case "Stop":
        this.releaseAll("terminal");
        this.setStatus("waiting_input");
        break;
      case "StopFailure":
        this.releaseAll("terminal");
        this.setStatus("error", String(input.error ?? input.reason ?? tr`Échec du tour`));
        break;
      case "SessionEnd":
        this.setDone("process_exit");
        break;
    }
  }

  /* ---------- actions du hub ---------- */

  async send(text: string, images: SavedImage[] = []): Promise<{ queued: boolean }> {
    const t = [text.trim(), imagesMarker(images)].filter(Boolean).join("\n\n");
    if (!t) throw new ApiError(400, "bad_request", tr`text vide`);
    if (this.session.status === "done") throw new ApiError(409, "conflict", tr`Session tmux terminée (relance claude dans le terminal)`);
    // Statut peut-être périmé (dialogue fermé par Échap sans hook) : on regarde l'écran avant de refuser.
    if (this.session.status === "waiting_permission" && !this.held.size) await this.reconcile(true);
    if (this.session.status === "waiting_permission") {
      // Les touches iraient dans la boîte de dialogue du terminal.
      throw new ApiError(409, "conflict", tr`Une demande de permission est ouverte : réponds-y d'abord`);
    }
    const queued = this.session.status === "running";
    await pasteAndSubmit(this.paneId, t);
    setTimeout(() => this.tail?.poke(), 500);
    // v0.12 : une commande « / » (/clear, /cost…) ne lance pas forcément un tour : on regarde le terminal
    if (/^\/[\w:.-]+/.test(t) && !images.length) {
      if (!queued) this.settleAfterSlash();
    } else this.setStatus("running");
    return { queued };
  }

  /** Après une commande « / » : Claude travaille (« esc to interrupt ») → running, sinon → waiting_input. */
  private settleAfterSlash() {
    for (const ms of [1500, 4000, 10000]) {
      setTimeout(async () => {
        if (this.session.status === "done" || this.session.status === "waiting_permission" || this.held.size) return;
        const seen = screenStatus(await capturePane(this.paneId, 30));
        if (seen === "running") this.setStatus("running");
        else if (this.session.status === "running") this.setStatus("waiting_input");
      }, ms);
    }
  }

  async interrupt(): Promise<void> {
    if (this.session.status === "done") return;
    this.releaseAll("interrupt");
    await sendKeys(this.paneId, "Escape");
    this.setStatus("waiting_input");
  }

  /** v0.9 : /model et /effort tapés dans Claude Code (seulement entre deux tours). */
  private async slash(cmd: string) {
    if (this.session.status === "running" || this.session.status === "waiting_permission") await this.reconcile(true);
    if (this.session.status !== "waiting_input" && this.session.status !== "error") {
      throw new ApiError(409, "conflict", tr`Claude travaille ou attend une réponse dans le terminal : réessaie à la fin du tour`);
    }
    const snap = snapshotClaudeDefaults();
    await pasteAndSubmit(this.paneId, cmd);
    setTimeout(() => this.tail?.poke(), 500);
    // Claude Code enregistre le choix comme défaut global : on remet les défauts de l'utilisateur.
    for (const ms of [1500, 4000]) setTimeout(() => restoreClaudeDefaults(snap), ms);
  }

  async setModel(model: string): Promise<void> {
    if (!/^[\w.:\[\]-]{1,80}$/.test(model)) throw new ApiError(400, "bad_request", tr`Nom de modèle invalide`);
    await this.slash(`/model ${model}`);
    this.session.model = model;
    this.session.updatedAt = new Date().toISOString();
    emit("session.updated", { session: this.session });
  }

  async setEffort(effort: EffortLevel): Promise<void> {
    await this.slash(`/effort ${effort}`);
    this.session.effort = effort;
    this.session.updatedAt = new Date().toISOString();
    emit("session.updated", { session: this.session });
  }

  async setPermissionMode(): Promise<void> {
    throw new ApiError(501, "not_supported", tr`Le mode de permission d'une session tmux se change dans le terminal (Maj+Tab)`);
  }

  /** Moment du lancement par le hub : le scan ne la déclare pas terminée avant que claude ait démarré. */
  launchedAt = 0;

  /**
   * v0.7 : ferme n'importe quelle session tmux. Interruption si un tour tourne, puis /exit ; la session tmux
   * n'est supprimée que si elle est dédiée (hub-… lancée par le hub, cc-… du wrapper claude).
   */
  async close(): Promise<void> {
    if (this.session.status === "done") return;
    const name = (this.session.tmux?.target ?? "").split(":")[0];
    const dedicated = name.startsWith(HUB_TMUX_PREFIX) || name.startsWith("cc-");
    this.releaseAll("hub");
    await TmuxSession.onBeforeClose?.().catch(() => {});
    // Wrapper `claude` (cc-…) : le shell de l'onglet se termine aussi après tmux, pour que la fenêtre se ferme.
    if (name.startsWith("cc-")) {
      try {
        fs.mkdirSync(CLOSED_DIR, { recursive: true });
        fs.writeFileSync(path.join(CLOSED_DIR, name), "");
      } catch {
        /* au pire l'onglet reste ouvert */
      }
    }
    if (this.session.status === "running" || this.session.status === "waiting_permission") {
      await sendKeys(this.paneId, "Escape").catch(() => {});
      await sleep(500);
    }
    try {
      await clearInput(this.paneId);
      await sendKeys(this.paneId, "-l", "/exit");
      await sleep(150);
      await sendKeys(this.paneId, "Enter");
    } catch {
      /* pane déjà fermé */
    }
    for (let i = 0; i < 30 && (await paneStillRunsClaude(this.paneId)); i++) await sleep(200);
    if (dedicated) await killTmuxSession(name);
    this.setDone("closed");
  }

  /** v0.7 — GET /screen : écran du terminal. */
  async screen(history: number): Promise<{ text: string; cols: number; rows: number; cursorX?: number; cursorY?: number; ts: string }> {
    if (this.session.status === "done") throw new ApiError(409, "conflict", tr`Session terminée`);
    const info = await paneInfo(this.paneId);
    if (!info) throw new ApiError(409, "conflict", tr`Pane tmux introuvable`);
    const text = await capturePaneScreen(this.paneId, history);
    return { text, cols: info.cols, rows: info.rows, cursorX: info.cursorX, cursorY: info.cursorY, ts: new Date().toISOString() };
  }

  /** v0.7 — POST /keys : touches pour les menus de Claude Code. */
  async keys(keys: unknown): Promise<void> {
    if (!Array.isArray(keys) || !keys.length || keys.length > 20) throw new ApiError(400, "bad_request", tr`keys : 1 à 20 touches`);
    for (const k of keys) {
      const ok = typeof k === "string" && (NAMED_KEYS.has(k) || (/^[\x20-\x7e\u00a0-\uffff]$/u.test(k) && [...k].length === 1));
      if (!ok) throw new ApiError(400, "bad_request", tr`Touche non acceptée : ${JSON.stringify(k)} (le texte passe par POST /messages)`);
    }
    if (this.session.status === "done") throw new ApiError(409, "conflict", tr`Session terminée`);
    await sendKeyList(this.paneId, keys as string[]);
    setTimeout(() => this.tail?.poke(), 300);
    this.reconcileSoon();
  }

  resolveRequest(requestId: string, body: DecisionBody): PendingRequest {
    const h = this.held.get(requestId);
    if (!h) throw new ApiError(404, "not_found", tr`Demande inconnue, expirée ou déjà tranchée`);
    if (body.decision !== "allow" && body.decision !== "deny") {
      throw new ApiError(400, "bad_request", tr`decision doit valoir "allow" ou "deny"`);
    }
    const decision: HookDecision =
      body.decision === "allow"
        ? {
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision: { behavior: "allow", ...(body.remember && h.suggestions?.length ? { updatedPermissions: h.suggestions } : {}) },
            },
          }
        : {
            hookSpecificOutput: {
              hookEventName: "PermissionRequest",
              decision: { behavior: "deny", message: body.message?.trim() || tr`Refusé depuis le hub`, interrupt: !!body.interrupt },
            },
          };
    const req = h.req;
    this.release(requestId, decision, body.decision, "hub");
    if (this.held.size === 0) this.setStatus("running");
    return req;
  }
}
