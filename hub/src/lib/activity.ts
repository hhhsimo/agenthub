import type { Session, ToolInfo } from "../api/types";
import type { LastTool } from "../store";
import type { IconName } from "../components/Icon";
import { hostName } from "./host";
import { tr } from "./i18n";

export type Tone = "attention" | "error" | "normal" | "muted";
export type Activity = { icon: IconName; label: string; tone: Tone; busy: boolean };

export function basename(p: unknown): string {
  const s = String(p ?? "");
  return s.split(/[\\/]/).filter(Boolean).pop() ?? s;
}

export function toolIcon(name: string): IconName {
  if (name === "Bash" || name === "BashOutput" || name === "KillShell") return "terminal";
  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") return "edit";
  if (name === "Read" || name === "NotebookRead") return "read";
  if (name === "Grep" || name === "Glob" || name === "LS" || name === "WebSearch" || name === "WebFetch") return "search";
  if (name === "Agent" || name === "Task") return "agent";
  if (name === "AskUserQuestion") return "reply";
  if (name === "TodoWrite") return "list";
  return "tool";
}

function short(s: unknown, n = 60): string {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/** Phrase courte au présent : « Exécute npm test », « Modifie Profile.tsx »… */
export function toolPhrase(t: ToolInfo): string {
  const i = t.input ?? {};
  switch (t.name) {
    case "Bash":
      return tr`Exécute ${short(i.command, 48)}`;
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return tr`Modifie ${basename(i.file_path ?? i.notebook_path)}`;
    case "Write":
      return tr`Écrit ${basename(i.file_path)}`;
    case "Read":
      return tr`Lit ${basename(i.file_path)}`;
    case "Grep":
      return tr`Cherche « ${short(i.pattern, 32)} »`;
    case "Glob":
      return tr`Liste ${short(i.pattern, 40)}`;
    case "WebSearch":
      return tr`Recherche web « ${short(i.query, 32)} »`;
    case "WebFetch":
      return tr`Lit une page web`;
    case "Agent":
    case "Task":
      return tr`Sous-agent : ${short(i.description ?? i.prompt, 40)}`;
    case "TodoWrite":
      return tr`Met à jour sa liste de tâches`;
    default:
      return short(t.summary || t.name, 60);
  }
}

/** Ce que fait l'agent en ce moment / ce qu'il attend. */
export function activityOf(s: Session, last: LastTool | undefined): Activity {
  const req = s.pendingRequests[0];
  // v0.5 : session Terminal hors tmux → la validation se donne dans le Terminal du Mac
  if (s.source === "terminal" && s.status === "waiting_permission")
    return { icon: "permission", label: tr`Attend une validation dans le Terminal du ${hostName()}`, tone: "attention", busy: false };
  // claude au repos dans un onglet Terminal (souvent depuis des jours) : pas une demande adressée au hub
  if (s.source === "terminal" && s.status === "waiting_input")
    return { icon: "terminal", label: tr`Ouvert dans le Terminal du ${hostName()}`, tone: "muted", busy: false };
  if (req?.kind === "permission" || s.status === "waiting_permission") {
    const what = req ? (req.toolName === "Bash" ? short(req.input.command, 40) : req.input.file_path ? basename(req.input.file_path) : req.toolName) : "";
    return { icon: "permission", label: what ? tr`Attend ta validation · ${what}` : tr`Attend ta validation`, tone: "attention", busy: false };
  }
  if (req?.kind === "question") return { icon: "reply", label: tr`Te pose une question`, tone: "attention", busy: false };
  // tmux : les questions (AskUserQuestion) ne sont pas relayées au hub (CONTRACT §7)
  if (s.source === "tmux" && last && !last.done && last.tool.name === "AskUserQuestion" && s.status !== "done")
    return { icon: "reply", label: tr`Question dans le terminal`, tone: "attention", busy: false };
  switch (s.status) {
    case "waiting_input":
      return { icon: "reply", label: tr`Attend ta réponse`, tone: "attention", busy: false };
    case "error":
      return { icon: "error", label: s.error ? tr`Erreur · ${short(s.error, 50)}` : tr`Erreur`, tone: "error", busy: false };
    case "done":
      return { icon: "done", label: tr`Terminé`, tone: "muted", busy: false };
    case "running": {
      if (last && !last.done) return { icon: toolIcon(last.tool.name), label: toolPhrase(last.tool), tone: "normal", busy: true };
      if (!last && s.lastMessage?.kind === "tool_use") {
        const name = s.lastMessage.text.split(":")[0];
        return { icon: toolIcon(name), label: short(s.lastMessage.text, 60), tone: "normal", busy: true };
      }
      return { icon: "think", label: tr`Réfléchit…`, tone: "normal", busy: true };
    }
  }
}

export const ATTENTION_ORDER: Record<Session["status"], number> = {
  waiting_permission: 0,
  waiting_input: 1,
  error: 2,
  running: 3,
  done: 4,
};

export function needsYou(s: Session): boolean {
  if (s.source === "terminal") return s.status === "waiting_permission"; // lecture seule : seul un blocage dans le Terminal compte
  return s.status === "waiting_permission" || s.pendingRequests.length > 0 || s.status === "waiting_input";
}
