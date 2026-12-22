import type { MessageDraft, MessageImage } from "../types.js";
import { saveBase64Image } from "../agentImages.js";
import { tr } from "../i18n.js";

const MAX_RESULT_CHARS = 20_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Block = any;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

function oneLine(s: string, max = 120): string {
  const l = s.replace(/\s+/g, " ").trim();
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
}

/** Résumé d'une ligne d'un appel d'outil, ex. "Bash: npm test". */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const i = input ?? {};
  const pick =
    str(i.command) ??
    str(i.file_path) ??
    str(i.notebook_path) ??
    str(i.path) ??
    str(i.pattern) ??
    str(i.url) ??
    str(i.query) ??
    str(i.description) ??
    str(i.prompt) ??
    (Array.isArray(i.questions) ? str((i.questions[0] as any)?.question) : undefined) ??
    Object.values(i).map(str).find(Boolean);
  return pick ? `${name}: ${oneLine(pick)}` : name;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b: Block) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : b?.type ? `[${b.type}]` : ""))
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

/** Convertit un message "assistant" du SDK (1 bloc en général) en brouillons de Message. */
export function fromAssistant(msg: Block): MessageDraft[] {
  const parent = msg.parent_tool_use_id ?? undefined;
  const out: MessageDraft[] = [];
  for (const b of (msg.message?.content ?? []) as Block[]) {
    if (b.type === "text" && b.text) {
      out.push({ role: "assistant", kind: "text", text: b.text, parentToolUseId: parent });
    } else if (b.type === "thinking") {
      out.push({ role: "assistant", kind: "thinking", text: b.thinking ?? "", parentToolUseId: parent });
    } else if (b.type === "tool_use" || b.type === "server_tool_use" || b.type === "mcp_tool_use") {
      const input = (b.input ?? {}) as Record<string, unknown>;
      out.push({
        role: "assistant",
        kind: "tool_use",
        parentToolUseId: parent,
        tool: { toolUseId: b.id, name: b.name, input, summary: toolSummary(b.name, input) },
      });
    }
  }
  if (msg.error && out.length === 0) {
    out.push({ role: "system", kind: "system", text: tr`Erreur API : ${msg.error}`, parentToolUseId: parent });
  }
  return out;
}

/** Messages "user" du flux SDK : on ne garde que les résultats d'outils (les prompts sont écrits par le hub). */
export function fromUser(msg: Block): MessageDraft[] {
  const parent = msg.parent_tool_use_id ?? undefined;
  const content = msg.message?.content;
  if (!Array.isArray(content)) return [];
  const out: MessageDraft[] = [];
  for (const b of content as Block[]) {
    if (b.type !== "tool_result") continue;
    const full = toolResultText(b.content);
    // v0.9 : images renvoyées par l'outil (Read d'une image, MCP…) → fichiers affichables par le hub.
    const images: MessageImage[] = [];
    for (const c of Array.isArray(b.content) ? (b.content as Block[]) : []) {
      if (c?.type === "image" && c.source?.type === "base64" && images.length < 8) {
        const img = saveBase64Image(c.source.media_type, c.source.data);
        if (img) images.push(img);
      }
    }
    out.push({
      ...(images.length ? { images } : {}),
      role: "tool",
      kind: "tool_result",
      parentToolUseId: parent,
      toolResult: {
        toolUseId: b.tool_use_id,
        isError: !!b.is_error,
        content: full.slice(0, MAX_RESULT_CHARS),
        truncated: full.length > MAX_RESULT_CHARS,
      },
    });
  }
  return out;
}

export function fromResult(msg: Block, interrupted: boolean): MessageDraft {
  return {
    role: "system",
    kind: "result",
    result: {
      subtype: interrupted ? "interrupted" : msg.subtype,
      durationMs: msg.duration_ms ?? 0,
      costUsd: msg.total_cost_usd ?? 0,
      numTurns: msg.num_turns ?? 0,
    },
  };
}
