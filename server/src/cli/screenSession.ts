import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { emit } from "../bus.js";
import type { DecisionBody } from "../sessions/sdkSession.js";
import { appendMessage } from "../store.js";
import { capturePane, killTmuxSession, paste, sendKeys } from "../tmux/tmux.js";
import { tr } from "../i18n.js";
import { CLOSED_DIR, HUB_TMUX_PREFIX, TmuxSession } from "../tmux/tmuxSession.js";
import { TranscriptTail } from "../tmux/transcript.js";
import { ApiError, type MessageDraft, type PendingRequest, type ResolvedBy, type SessionStatus } from "../types.js";
import { imagesMarker, type SavedImage } from "../uploads.js";

/**
 * Base des agents en ligne de commande suivis sans hook (Gemini `agy`, Codex) : un vrai terminal tmux visible, le statut
 * et les demandes de permission lus sur l'écran, les messages dans l'historique que l'outil écrit lui-même.
 * Écran, touches, interruption et fin de session : ceux des sessions tmux de Claude.
 */

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Demande de permission lue à l'écran ; deux relevés identiques = la même demande. */
export type CliDialog = { what: string; question: string };
export type CliScreen<D extends CliDialog = CliDialog> = { status: SessionStatus; dialog?: D };
export type InputBox = { start: number; end: number };
export type CliEvent = { drafts: MessageDraft[]; model?: string; userText?: string };

const sameDialog = (a: CliDialog, b?: CliDialog) => !!b && a.what === b.what && a.question === b.question;

export abstract class ScreenSession<D extends CliDialog = CliDialog> extends TmuxSession {
  private reader?: { parse(entry: unknown): CliEvent };
  private dialog?: { req: PendingRequest; screen: D };
  private idleSeen = 0;
  /** Juste après un envoi ou une réponse, l'écran peut encore montrer l'état d'avant. */
  protected settleUntil = 0;

  /** Nom affiché (« Gemini ») et commande à relancer (« agy »). */
  protected abstract readonly label: string;
  protected abstract readonly command: string;
  /** Préfixe des sessions tmux ouvertes par le wrapper zsh de cet outil. */
  protected abstract readonly wrapperPrefix: string;
  abstract conversationId: string | undefined;
  protected abstract readScreen(screen: string): CliScreen<D> | undefined;
  protected abstract findInputBox(lines: string[]): InputBox | undefined;
  protected abstract transcriptFile(conversationId: string): string | undefined;
  protected abstract newReader(): { parse(entry: unknown): CliEvent };
  protected abstract describeDialog(d: D): Pick<PendingRequest, "toolName" | "input" | "title" | "description" | "canRemember">;
  /** Touches de la réponse. `remember` : « toujours », seulement si describeDialog l'a proposé. */
  protected abstract pressAnswer(d: D, allow: boolean, remember: boolean): Promise<void>;
  /** Demande déjà couverte par un « toujours » de l'utilisateur. */
  protected alreadyAllowed(_d: D): boolean {
    return false;
  }
  /** Après un refus, l'agent continue-t-il son tour ? */
  protected runsAfterDeny(_d: D): boolean {
    return false;
  }
  /** Une commande « / » qui lance un vrai tour. */
  protected slashStartsTurn(_text: string): boolean {
    return false;
  }

  /* ---------- historique ---------- */

  setConversation(id: string) {
    if (this.conversationId !== id) {
      this.conversationId = id;
      this.updated();
    }
    const file = this.transcriptFile(id);
    if (!file || this.tail?.file === file) return;
    this.tail?.stop();
    this.reader = this.newReader();
    this.tail = new TranscriptTail(file, (entry, initial) => this.onEntry(entry, initial));
    this.tail.start();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected override onEntry(entry: any, initial: boolean) {
    if (!this.reader) return;
    const ev = this.reader.parse(entry);
    let changed = false;
    if (ev.model && ev.model !== this.session.model) {
      this.session.model = ev.model;
      changed = true;
    }
    if (ev.userText !== undefined && /^\(tmux\)/.test(this.session.title)) {
      this.session.title = ev.userText.replace(/\s+/g, " ").slice(0, 60) || tr`Image jointe`;
      changed = true;
    }
    for (const d of ev.drafts) {
      const message = appendMessage(this.session, d, false);
      if (initial) continue;
      emit("message", { message });
      if (message.kind === "tool_use" && message.tool) emit("tool_use", { sessionId: this.session.id, messageId: message.id, tool: message.tool });
    }
    if (changed && !initial) this.updated();
  }

  override inferStatusFromTranscript(): SessionStatus {
    return "waiting_input"; // l'écran corrige au relevé suivant
  }

  /* ---------- statut et permissions, lus sur l'écran ---------- */

  override async reconcile(immediate = false): Promise<void> {
    const st = this.session.status;
    if (st === "done" || Date.now() < this.settleUntil) return;
    const seen = this.readScreen(await capturePane(this.paneId, 0));
    if (!seen || (this.session.status as SessionStatus) === "done") return;
    if (seen.status === "waiting_permission") {
      this.idleSeen = 0;
      if (this.dialog && !(seen.dialog && sameDialog(this.dialog.screen, seen.dialog))) this.clearDialog("deny", "terminal");
      if (seen.dialog && !this.dialog && this.alreadyAllowed(seen.dialog)) {
        await this.answer(seen.dialog, true, false);
        return;
      }
      if (seen.dialog && !this.dialog) this.openDialog(seen.dialog);
      this.setStatus("waiting_permission");
      return;
    }
    if (this.dialog) this.clearDialog(seen.status === "running" ? "allow" : "deny", "terminal"); // réponse donnée dans le terminal
    if (seen.status === "waiting_input" && st === "running" && !immediate && ++this.idleSeen < 2) return;
    this.idleSeen = 0;
    if (seen.status === "waiting_input") this.tail?.poke(); // dernier texte avant la notification de fin de tour
    this.setStatus(seen.status);
  }

  private openDialog(screen: D) {
    const req: PendingRequest = {
      requestId: randomUUID(),
      sessionId: this.session.id,
      kind: "permission",
      ...this.describeDialog(screen),
      createdAt: new Date().toISOString(),
    };
    this.dialog = { req, screen };
    this.session.pendingRequests.push(req);
    emit("permission.request", { request: req });
  }

  private clearDialog(decision: "allow" | "deny", by: ResolvedBy) {
    const d = this.dialog;
    if (!d) return;
    this.dialog = undefined;
    this.session.pendingRequests = this.session.pendingRequests.filter((r) => r.requestId !== d.req.requestId);
    emit("permission.resolved", { sessionId: this.session.id, requestId: d.req.requestId, decision, by });
  }

  override releaseAll(by: ResolvedBy) {
    super.releaseAll(by);
    this.clearDialog("deny", by);
  }

  override resolveRequest(requestId: string, body: DecisionBody): PendingRequest {
    const d = this.dialog;
    if (!d || d.req.requestId !== requestId) throw new ApiError(404, "not_found", tr`Demande inconnue, expirée ou déjà tranchée`);
    if (body.decision !== "allow" && body.decision !== "deny") throw new ApiError(400, "bad_request", tr`decision doit valoir "allow" ou "deny"`);
    const allow = body.decision === "allow";
    this.clearDialog(body.decision, "hub");
    void this.answer(d.screen, allow, allow && !!body.remember && d.req.canRemember).catch(() => {});
    return d.req;
  }

  /** N'appuie que si la même demande est encore à l'écran (sinon l'accord irait à une autre action). */
  private async answer(asked: D, allow: boolean, remember: boolean) {
    const now = this.readScreen(await capturePane(this.paneId, 0));
    if (now?.dialog && sameDialog(asked, now.dialog)) {
      this.settleUntil = Date.now() + 1200;
      await this.pressAnswer(asked, allow, remember);
      this.setStatus(allow || this.runsAfterDeny(asked) ? "running" : "waiting_input");
    }
    setTimeout(() => void this.reconcile(true).catch(() => {}), 1500);
  }

  /* ---------- actions du hub ---------- */

  override async send(text: string, images: SavedImage[] = []): Promise<{ queued: boolean }> {
    const t = [text.trim(), imagesMarker(images)].filter(Boolean).join("\n\n");
    if (!t) throw new ApiError(400, "bad_request", tr`text vide`);
    if (this.session.status === "done") throw new ApiError(409, "conflict", tr`Session terminée (relance ${this.command} dans le terminal)`);
    // Écran relu à chaque envoi : le texte ne doit jamais partir dans une boîte de dialogue.
    let seen = this.readScreen(await capturePane(this.paneId, 0));
    // Tout juste lancé : l'outil met quelques secondes à afficher sa zone de saisie.
    while (!seen && Date.now() - this.launchedAt < 20_000) {
      await sleep(300);
      seen = this.readScreen(await capturePane(this.paneId, 0));
    }
    if (!seen) throw new ApiError(409, "conflict", tr`${this.label} n'est pas prêt : regarde l'onglet Terminal, puis réessaie`);
    if (seen.status === "waiting_permission") throw new ApiError(409, "conflict", tr`Une demande de permission est ouverte : réponds-y d'abord`);
    const queued = seen.status === "running";
    await this.clearInput();
    await sleep(100);
    await this.submit(t);
    this.idleSeen = 0;
    if (!t.startsWith("/") || this.slashStartsTurn(t)) this.setStatus("running");
    return { queued };
  }

  override async interrupt(): Promise<void> {
    this.settleUntil = Date.now() + 1200;
    await super.interrupt();
  }

  override async setModel(): Promise<void> {
    throw new ApiError(501, "not_supported", tr`Le modèle de ${this.label} se choisit au lancement, ou avec /model dans le terminal`);
  }

  override async setEffort(): Promise<void> {
    throw new ApiError(501, "not_supported", tr`L'effort de ${this.label} se choisit au lancement, ou avec /model dans le terminal`);
  }

  override async setPermissionMode(): Promise<void> {
    throw new ApiError(501, "not_supported", tr`Le mode de permission de ${this.label} se change dans le terminal`);
  }

  override async close(): Promise<void> {
    if (this.session.status === "done") return;
    const name = (this.session.tmux?.target ?? "").split(":")[0];
    this.releaseAll("hub");
    await TmuxSession.onBeforeClose?.().catch(() => {});
    if (name.startsWith(this.wrapperPrefix)) {
      try {
        fs.mkdirSync(CLOSED_DIR, { recursive: true });
        fs.writeFileSync(path.join(CLOSED_DIR, name), "");
      } catch {
        /* au pire l'onglet reste ouvert */
      }
    }
    try {
      const seen = this.readScreen(await capturePane(this.paneId, 0));
      if (seen?.status !== "waiting_input") {
        await sendKeys(this.paneId, "Escape");
        await sleep(600);
      }
      if (this.readScreen(await capturePane(this.paneId, 0))?.status === "waiting_input") {
        await this.clearInput();
        await sendKeys(this.paneId, "-l", "/exit");
        await sleep(300);
        await sendKeys(this.paneId, "Enter");
        await sleep(1200);
      }
    } catch {
      /* pane déjà fermé */
    }
    // Session dédiée seulement ; dans un tmux ouvert à la main, le pane reste à l'utilisateur.
    if (name.startsWith(HUB_TMUX_PREFIX) || name.startsWith(this.wrapperPrefix)) await killTmuxSession(name);
    this.setDone("closed");
  }

  /**
   * Colle puis valide, en suivant la zone de saisie : une Entrée trop proche du collage peut être prise pour un retour
   * à la ligne (Codex sous Windows), et une machine lente affiche le texte avec retard. On attend donc de voir le texte
   * arriver, puis on vérifie qu'il est parti ; sinon Entrée est renvoyée.
   */
  private async submit(text: string): Promise<void> {
    const empty = await this.typed();
    await paste(this.paneId, text);
    let before = empty;
    for (let i = 0; i < 20 && before === empty; i++) {
      await sleep(150);
      before = await this.typed();
    }
    await sleep(200);
    for (let i = 0; i < 6; i++) {
      this.settleUntil = Date.now() + 1200;
      await sendKeys(this.paneId, "Enter");
      await sleep(400);
      // parti : la saisie a changé, ou une boîte de dialogue l'a remplacée
      if (before === empty || (await this.typed()) !== before) return;
    }
  }

  /** Première ligne de la zone de saisie (texte tapé, ou texte d'invite quand elle est vide). */
  private async typed(): Promise<string | undefined> {
    const lines = (await capturePane(this.paneId, 0)).replace(/\s+$/, "").split("\n");
    const box = this.findInputBox(lines);
    return box && lines[box.start].trimEnd();
  }

  /** Vide la zone de saisie, ligne par ligne. Jamais Ctrl-C : deux fois de suite, il quitte l'outil. */
  private async clearInput(): Promise<void> {
    const box = this.findInputBox((await capturePane(this.paneId, 0)).replace(/\s+$/, "").split("\n"));
    const n = Math.min(box ? box.end - box.start : 1, 50);
    for (let i = 0; i < n; i++) await sendKeys(this.paneId, "C-e", "C-u", ...(i < n - 1 ? ["BSpace"] : []));
  }
}
