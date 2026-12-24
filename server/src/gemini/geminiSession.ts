import path from "node:path";
import { ScreenSession, sleep, type InputBox } from "../cli/screenSession.js";
import { baseName } from "../platform.js";
import { tr } from "../i18n.js";
import { capturePane, sendKeys } from "../tmux/tmux.js";
import { allowSite, GEMINI_DIR, siteAllowed } from "./engine.js";
import { inputBox, readGeminiScreen, type GeminiDialog } from "./screen.js";
import { GeminiTranscript } from "./transcript.js";

/** Sessions ouvertes par le wrapper zsh `agy` (shell/cli-tmux.zsh). */
export const AGY_TMUX_PREFIX = "ag-";

export function geminiTranscriptFile(conversationId: string): string {
  return path.join(GEMINI_DIR, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

/** Session Gemini (`agy`) dans un terminal tmux visible. */
export class GeminiSession extends ScreenSession<GeminiDialog> {
  protected readonly label = "Gemini";
  protected readonly command = "agy";
  protected readonly wrapperPrefix = AGY_TMUX_PREFIX;

  get conversationId(): string | undefined {
    return this.session.geminiConversationId;
  }
  set conversationId(id: string | undefined) {
    this.session.geminiConversationId = id;
  }

  protected readScreen(screen: string) {
    return readGeminiScreen(screen);
  }
  protected findInputBox(lines: string[]): InputBox | undefined {
    return inputBox(lines);
  }
  protected transcriptFile(id: string) {
    return geminiTranscriptFile(id);
  }
  protected newReader() {
    return new GeminiTranscript();
  }

  protected describeDialog(d: GeminiDialog) {
    return {
      toolName: d.trust ? "Folder" : d.site ? "Chrome" : d.sub ? "Subagent" : "Bash",
      input: d.trust ? { path: d.what } : d.site ? { url: d.site } : { command: d.what },
      title: d.trust ? tr`Faire confiance au dossier ${baseName(d.what)} ?` : d.site ? tr`Gemini veut agir sur ${d.site} dans Chrome` : tr`${"Gemini"} demande : ${d.what.replace(/\s+/g, " ").slice(0, 120)}`,
      description: d.trust ? tr`${"Gemini"} pourra lire, modifier et exécuter les fichiers de ce dossier. Demandé une seule fois par projet.` : d.site ? tr`Dans Chrome : ${d.question}` : d.sub ? tr`Sous-agent : ${d.question}` : d.question,
      canRemember: !!d.site, // « toujours » = ce site
    };
  }

  /** Site approuvé « toujours » pendant cette session : agy ne relit pas forcément ses réglages. */
  protected override alreadyAllowed(d: GeminiDialog) {
    return !!d.site && siteAllowed(d.site);
  }
  protected override runsAfterDeny(d: GeminiDialog) {
    return !!d.sub;
  }
  /** « /browser … » lance un tour ; /model, /config… non. */
  protected override slashStartsTurn(text: string) {
    return /^\/browser\s/.test(text);
  }

  protected async pressAnswer(d: GeminiDialog, allow: boolean, remember: boolean) {
    if (remember && d.site) allowSite(d.site);
    if (d.sub && allow) await sendKeys(this.paneId, "C-k");
    else if (d.sub) {
      // Refus : panneau du sous-agent (alt+j) → « 2. No, deny », puis retour à la conversation.
      await sendKeys(this.paneId, "M-j");
      await sleep(700);
      if (/Approval Required/.test(await capturePane(this.paneId, 0))) {
        await sendKeys(this.paneId, "Down");
        await sleep(150);
        await sendKeys(this.paneId, "Enter");
        await sleep(500);
      }
      await sendKeys(this.paneId, "Escape");
    } else if (allow) await sendKeys(this.paneId, "Enter");
    else if (d.trust) await sendKeys(this.paneId, "Down", "Enter"); // « No, exit » : agy se ferme
    else await sendKeys(this.paneId, "Escape");
  }
}
