import type { CliEvent } from "../cli/screenSession.js";
import type { MessageDraft } from "../types.js";
import { tr } from "../i18n.js";
import { toolSummary } from "../sessions/normalize.js";
import { parseImagesMarker } from "../uploads.js";

/**
 * Historique d'une session Codex : ~/.codex/sessions/AAAA/MM/JJ/rollout-<date>-<id>.jsonl. OpenAI le dit instable :
 * tout ce qui est inconnu est ignoré. Textes : événements item_completed. Outils : response_item (affichés dès l'appel),
 * complétés par les items CommandExecution / FileChange / McpToolCall quand l'appel n'a pas été vu sous cette forme.
 */
const MAX_RESULT_CHARS = 20_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
const texts = (v: any): string => (Array.isArray(v) ? v.map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).filter(Boolean).join("\n") : typeof v === "string" ? v : "");

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === "object" ? v : { input: String(raw) };
  } catch {
    return raw ? { input: String(raw) } : {};
  }
}

const shell = (c: unknown) => (Array.isArray(c) ? String(/^-l?c$/.test(String(c[1])) ? c[2] : c.join(" ")) : String(c ?? ""));

function use(id: string, name: string, input: Record<string, unknown>, ts?: string): MessageDraft {
  return { role: "assistant", kind: "tool_use", tool: { toolUseId: id, name, input, summary: toolSummary(name, input) }, ts };
}
function result(id: string, content: string, isError: boolean, ts?: string): MessageDraft {
  return { role: "tool", kind: "tool_result", toolResult: { toolUseId: id, isError, content: content.slice(0, MAX_RESULT_CHARS), truncated: content.length > MAX_RESULT_CHARS }, ts };
}

export class CodexTranscript {
  private calls = new Set<string>();
  private results = new Set<string>();

  private call(id: string, name: string, input: Record<string, unknown>, ts?: string): MessageDraft[] {
    if (this.calls.has(id)) return [];
    this.calls.add(id);
    return [use(id, name, input, ts)];
  }
  private output(id: string, content: string, isError: boolean, ts?: string): MessageDraft[] {
    if (this.results.has(id) || !this.calls.has(id)) return [];
    this.results.add(id);
    return [result(id, content, isError, ts)];
  }

  parse(entry: any): CliEvent {
    const p = entry?.payload;
    if (!p || typeof p !== "object") return { drafts: [] };
    const ts = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
    if (entry.type === "turn_context") return { drafts: [], ...(typeof p.model === "string" ? { model: p.model } : {}) };
    if (entry.type === "response_item") return { drafts: this.responseItem(p, ts) };
    if (entry.type !== "event_msg") return { drafts: [] };
    if (p.type === "turn_aborted") return { drafts: [{ role: "system", kind: "system", text: tr`Tour interrompu`, ts }] };
    if (p.type === "error" && typeof p.message === "string") return { drafts: [{ role: "system", kind: "system", text: tr`Erreur ${"Codex"} : ${p.message.slice(0, 500)}`, ts }] };
    return p.type === "item_completed" && p.item ? this.item(p.item, ts) : { drafts: [] };
  }

  private responseItem(p: any, ts?: string): MessageDraft[] {
    const id = String(p.call_id ?? "");
    if (!id) return [];
    if (p.type === "function_call" || p.type === "custom_tool_call") {
      const args = parseArgs(p.arguments ?? p.input);
      if (/^(exec_command|shell|shell_command|local_shell)$/.test(p.name)) return this.call(id, "Bash", { command: shell(args.cmd ?? args.command) }, ts);
      if (p.name === "apply_patch") {
        const patch = String(args.input ?? args.patch ?? "");
        const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
        return this.call(id, "Edit", { file_path: files[0] ?? "", ...(files.length > 1 ? { files } : {}), patch: patch.slice(0, 4000) }, ts);
      }
      if (p.name === "write_stdin") return []; // suite d'une commande déjà affichée
      return this.call(id, p.namespace ? `${p.namespace}__${p.name}` : String(p.name ?? "tool"), args, ts);
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const raw = texts(p.output?.content ?? p.output) || (p.output ? JSON.stringify(p.output) : "");
      const code = raw.match(/^Process exited with code (-?\d+)$/m)?.[1];
      const at = raw.search(/^Output:$/m);
      return this.output(id, at >= 0 ? raw.slice(at + 8) : raw, (code !== undefined && code !== "0") || /aborted by user$/.test(raw.trim()), ts);
    }
    return [];
  }

  private item(it: any, ts?: string): CliEvent {
    const id = String(it.id ?? "");
    const failed = /^(failed|declined)$/.test(String(it.status ?? ""));
    switch (it.type) {
      case "UserMessage": {
        const text = texts(it.content).trim();
        const p = parseImagesMarker(text);
        if (!text) return { drafts: [] };
        return { userText: p.text, drafts: [{ role: "user", kind: "text", text: p.text, ...(p.images ? { images: p.images } : {}), ts }] };
      }
      case "AgentMessage": {
        const text = texts(it.content).trim();
        return { drafts: text ? [{ role: "assistant", kind: "text", text, ts }] : [] };
      }
      case "Reasoning": {
        const text = texts(it.summary_text ?? it.summary).trim();
        return { drafts: text ? [{ role: "assistant", kind: "thinking", text, ts }] : [] };
      }
      case "CommandExecution":
        return { drafts: [...this.call(id, "Bash", { command: shell(it.command) }, ts), ...this.output(id, String(it.aggregated_output ?? (failed ? tr`Commande refusée` : "")), failed || (it.exit_code ?? 0) !== 0, ts)] };
      case "FileChange": {
        const files = Array.isArray(it.changes) ? it.changes.map((c: any) => c?.path).filter(Boolean) : Object.keys(it.changes ?? {});
        return { drafts: [...this.call(id, "Edit", { file_path: String(files[0] ?? ""), ...(files.length > 1 ? { files } : {}) }, ts), ...this.output(id, failed ? tr`Modification refusée` : tr`Modifié : ${files.join(", ")}`, failed, ts)] };
      }
      case "McpToolCall":
        return { drafts: [...this.call(id, `mcp__${it.server ?? "mcp"}__${it.tool ?? "tool"}`, parseArgs(it.arguments), ts), ...this.output(id, texts(it.result?.content) || (it.error ? JSON.stringify(it.error) : ""), failed || !!it.error, ts)] };
      default:
        return { drafts: [] };
    }
  }
}
