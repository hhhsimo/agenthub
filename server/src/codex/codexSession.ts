import { ScreenSession, type InputBox } from "../cli/screenSession.js";
import { baseName } from "../platform.js";
import { tr } from "../i18n.js";
import { sendKeys } from "../tmux/tmux.js";
import { codexTranscriptFile } from "./rollouts.js";
import { codexInputBox, readCodexScreen, type CodexDialog } from "./screen.js";
import { CodexTranscript } from "./transcript.js";

/** Sessions ouvertes par le wrapper zsh `codex` (shell/cli-tmux.zsh). */
export const CODEX_TMUX_PREFIX = "cx-";

/** Session Codex dans un terminal tmux visible. */
export class CodexSession extends ScreenSession<CodexDialog> {
  protected readonly label = "Codex";
  protected readonly command = "codex";
  protected readonly wrapperPrefix = CODEX_TMUX_PREFIX;

  get conversationId(): string | undefined {
    return this.session.codexSessionId;
  }
  set conversationId(id: string | undefined) {
    this.session.codexSessionId = id;
  }

  protected readScreen(screen: string) {
    return readCodexScreen(screen);
  }
  protected findInputBox(lines: string[]): InputBox | undefined {
    return codexInputBox(lines);
  }
  protected transcriptFile(id: string) {
    return codexTranscriptFile(id);
  }
  protected newReader() {
    return new CodexTranscript();
  }

  protected describeDialog(d: CodexDialog) {
    return {
      toolName: d.trust ? "Folder" : "Bash",
      input: d.trust ? { path: d.what } : { command: d.what },
      title: d.trust ? tr`Faire confiance au dossier ${baseName(d.what)} ?` : tr`${"Codex"} demande : ${d.what.replace(/\s+/g, " ").slice(0, 120)}`,
      description: d.trust ? tr`${"Codex"} pourra lire, modifier et exécuter les fichiers de ce dossier. Demandé une seule fois par projet.` : d.question,
      canRemember: !!d.always, // « ne plus demander pour les commandes qui commencent ainsi »
    };
  }

  protected async pressAnswer(d: CodexDialog, allow: boolean, remember: boolean) {
    if (allow) await sendKeys(this.paneId, remember && d.always ? "p" : "Enter");
    else await sendKeys(this.paneId, d.trust ? "C-c" : "Escape"); // dossier refusé : Codex se ferme
  }
}
