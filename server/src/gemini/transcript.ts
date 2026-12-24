import type { MessageDraft } from "../types.js";
import { tr } from "../i18n.js";
import { toolSummary } from "../sessions/normalize.js";
import { parseImagesMarker } from "../uploads.js";

/**
 * Historique d'une conversation `agy` : ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl.
 * Format non documenté par Google (relevé sur la 1.6.3) : tout ce qui est inconnu est ignoré, jamais d'exception.
 */

const MAX_RESULT_CHARS = 20_000;

/** Noms d'outils d'Antigravity → noms de Claude Code, pour que le hub affiche les mêmes libellés et icônes. */
const TOOL_NAMES: Record<string, string> = {
  run_command: "Bash",
  read_file: "Read",
  view_file: "Read",
  write_file: "Write",
  write_to_file: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  grep_search: "Grep",
  find_by_name: "Glob",
  list_dir: "Glob",
  search_web: "WebSearch",
  read_url: "WebFetch",
  read_url_content: "WebFetch",
};

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Les arguments sont des chaînes JSON (« "ls -la" ») : décodés quand c'est possible. */
function decodeArgs(args: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args && typeof args === "object" ? args : {})) {
    if (typeof v !== "string") out[k] = v;
    else {
      try {
        out[k] = JSON.parse(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function toolInfo(id: string, call: any) {
  const args = decodeArgs(call?.args);
  const raw = String(call?.name ?? "tool");
  let name = TOOL_NAMES[raw] ?? raw;
  const server = args.ServerName ?? args.server_name ?? args.server;
  const tool = args.ToolName ?? args.tool_name ?? args.tool;
  if (raw === "call_mcp_tool" && typeof tool === "string") name = `mcp__${typeof server === "string" ? server : "mcp"}__${tool}`;
  const input: Record<string, unknown> = { ...args };
  const cmd = args.CommandLine;
  const file = args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.FilePath;
  if (typeof cmd === "string") {
    delete input.CommandLine;
    input.command = cmd;
  } else if (typeof file === "string") {
    for (const k of ["Path", "AbsolutePath", "TargetFile", "FilePath"]) delete input[k];
    input.file_path = file;
  } else if (typeof args.Query === "string") input.query = args.Query;
  return { toolUseId: id, name, input, summary: toolSummary(name, input) };
}

export type GeminiEvent = { drafts: MessageDraft[]; model?: string; userText?: string };

/** Lecteur d'un transcript : garde les appels d'outils en attente de leur résultat (même ordre) et les étapes déjà vues. */
export class GeminiTranscript {
  private waiting: string[] = [];
  private seen = new Set<string>();

  parse(entry: any): GeminiEvent {
    const none: GeminiEvent = { drafts: [] };
    if (!entry || typeof entry !== "object" || typeof entry.type !== "string") return none;
    if (/^(RUNNING|PENDING|GENERATING|WAITING)$/.test(String(entry.status ?? ""))) return none; // étape pas finie : relue une fois écrite
    const key = `${entry.step_index}|${entry.type}|${entry.created_at}`;
    if (this.seen.has(key)) return none;
    this.seen.add(key);
    const ts = typeof entry.created_at === "string" ? entry.created_at : undefined;
    const content = typeof entry.content === "string" ? entry.content : "";

    if (entry.type === "USER_INPUT") {
      this.waiting = [];
      const m = content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
      const text = (m ? m[1] : content).trim();
      if (!text) return none;
      const p = parseImagesMarker(text);
      return { userText: p.text, drafts: [{ role: "user", kind: "text", text: p.text, ...(p.images ? { images: p.images } : {}), ts }] };
    }
    if (entry.type === "PLANNER_RESPONSE") {
      const drafts: MessageDraft[] = [];
      if (typeof entry.thinking === "string" && entry.thinking.trim()) drafts.push({ role: "assistant", kind: "thinking", text: entry.thinking.trim(), ts });
      if (content.trim()) drafts.push({ role: "assistant", kind: "text", text: content, ts });
      this.waiting = [];
      (Array.isArray(entry.tool_calls) ? entry.tool_calls : []).forEach((c: any, i: number) => {
        const id = `gemini-${entry.step_index}-${i}`;
        this.waiting.push(id);
        drafts.push({ role: "assistant", kind: "tool_use", tool: toolInfo(id, c), ts });
      });
      return { drafts, model: typeof entry.model === "string" ? entry.model : undefined };
    }
    if (entry.source === "MODEL" && this.waiting.length) {
      const id = this.waiting.shift()!;
      const body = (content || String(entry.error ?? "")).replace(/^(?:Created At: .*\n?)?(?:Completed At: .*\n?)?/, "").trimStart();
      const isError = entry.status === "ERROR" || entry.status === "CANCELED" || (typeof entry.exit_code === "number" && entry.exit_code !== 0);
      return {
        drafts: [
          {
            role: "tool",
            kind: "tool_result",
            toolResult: { toolUseId: id, isError, content: body.slice(0, MAX_RESULT_CHARS), truncated: body.length > MAX_RESULT_CHARS },
            ts,
          },
        ],
      };
    }
    if (typeof entry.error === "string" && entry.error.trim()) return { drafts: [{ role: "system", kind: "system", text: tr`Erreur ${"Gemini"} : ${entry.error.trim().slice(0, 500)}`, ts }] };
    return none;
  }
}
