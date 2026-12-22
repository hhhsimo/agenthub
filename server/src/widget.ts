import type { IncomingMessage } from "node:http";
import { env } from "./config.js";
import { localAddresses } from "./net.js";
import { baseName as base } from "./platform.js";
import { getProject } from "./projects.js";
import { listSessions } from "./sessions/manager.js";
import { getMessages } from "./store.js";
import type { Session, ToolInfo } from "./types.js";
import { tr } from "./i18n.js";

/**
 * §7 nonies (v0.14) — résumé en lecture seule pour le widget iPhone.
 * Le widget ne peut pas garder de secret : pas de token ici. `tailscale serve` ajoute l'en-tête
 * Tailscale-User-Login (et efface celui que le client aurait mis), on l'accepte seulement si la connexion
 * vient de la machine elle-même (tailscale serve) : depuis le réseau, un appareil pourrait l'inventer.
 */

const HOUR = 3_600_000;
const REST_AFTER_MS = 12 * HOUR; // même règle que le hub (hub/src/lib/sessions.ts)
const DONE_SHOWN_MS = 24 * HOUR;
const MAX_SESSIONS = 30;

export type WidgetState = "permission" | "question" | "reply" | "error" | "running" | "idle" | "done";
export type WidgetSession = { id: string; title: string; project: string; state: WidgetState; detail?: string; updatedAt: string };

export function isWidgetPath(method: string, url: string): boolean {
  return method === "GET" && (url === "/api/widget" || url.startsWith("/api/widget?"));
}

export function widgetAllowed(req: Pick<IncomingMessage, "headers" | "socket">, login = env.widgetLogin, own = localAddresses().map((a) => a.address)): boolean {
  if (!login) return false;
  const from = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (from !== "127.0.0.1" && from !== "::1" && !own.includes(from)) return false;
  const who = req.headers["tailscale-user-login"];
  return typeof who === "string" && who.trim().toLowerCase() === login;
}

const clip = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/** Phrase courte. Jamais la commande entière : elle peut contenir un secret. */
export function toolPhrase(name: string, input: Record<string, unknown> = {}): string {
  const file = base(input.file_path ?? input.notebook_path);
  switch (name) {
    case "PowerShell":
    case "Bash": {
      const words = String(input.command ?? "").trim().split(/\s+/);
      const safe = /^[\w./-]+$/.test(words[0] ?? "") ? [base(words[0]), /^[a-z][a-z:-]{0,15}$/.test(words[1] ?? "") ? words[1] : ""].join(" ").trim() : "";
      return safe ? tr`Exécute ${safe}` : tr`Exécute une commande`;
    }
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return tr`Modifie ${file}`;
    case "Write":
      return tr`Écrit ${file}`;
    case "Read":
      return tr`Lit ${file}`;
    case "Grep":
    case "Glob":
      return tr`Cherche dans le code`;
    case "WebSearch":
    case "WebFetch":
      return tr`Cherche sur le web`;
    case "Agent":
    case "Task":
      return tr`Lance un sous-agent`;
    case "TodoWrite":
      return tr`Met à jour son plan`;
    default:
      return tr`Utilise ${name.split("__").pop()}`;
  }
}

function lastTool(s: Session): ToolInfo | undefined {
  const { messages } = getMessages(s.id, Math.max(0, s.lastSeq - 30), 30);
  for (const m of messages.reverse()) {
    if (m.parentToolUseId) continue;
    if (m.kind === "tool_use") return m.tool;
    if (m.role === "user" && m.kind === "text") return undefined; // nouveau tour, pas encore d'outil
  }
  return undefined;
}

export function summarize(s: Session, now = Date.now(), tool: (s: Session) => ToolInfo | undefined = lastTool): WidgetSession | undefined {
  const age = now - Date.parse(s.updatedAt);
  const ask = s.pendingRequests[0];
  let state: WidgetState;
  let detail: string | undefined;
  if (s.status === "done") {
    if (age > DONE_SHOWN_MS) return undefined;
    state = "done";
  } else if (ask?.kind === "question") {
    state = "question";
  } else if (ask || s.status === "waiting_permission") {
    state = "permission";
    detail = ask ? toolPhrase(ask.toolName, ask.input) : undefined;
  } else if (s.status === "running") {
    state = "running";
    const t = tool(s);
    detail = t ? toolPhrase(t.name, t.input) : undefined;
  } else if (age > REST_AFTER_MS || (s.source === "terminal" && s.status === "waiting_input")) {
    state = "idle";
  } else {
    state = s.status === "error" ? "error" : "reply";
  }
  const folder = base(s.projectPath);
  const project = getProject(s.projectId)?.name ?? folder;
  const raw = s.title.replace(/^\((terminal|tmux)\)\s*/i, "").trim();
  const title = !raw || (raw !== s.title.trim() && raw === folder) ? `Claude · ${project}` : raw;
  return { id: s.id, title: clip(title, 80), project: clip(project, 40), state, ...(detail ? { detail: clip(detail, 60) } : {}), updatedAt: s.updatedAt };
}

const ORDER: WidgetState[] = ["permission", "question", "reply", "error", "running", "idle", "done"];

export function widgetSummary(): { ts: string; sessions: WidgetSession[] } {
  const sessions = listSessions({})
    .map((s) => summarize(s))
    .filter((s): s is WidgetSession => !!s)
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, MAX_SESSIONS);
  return { ts: new Date().toISOString(), sessions };
}
