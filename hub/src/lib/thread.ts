import type { Message, Media } from "../api/types";
import { lineCount } from "./format";

export type FileChange = { path: string; add: number; del: number; created: boolean };

export type Item =
  | { t: "user"; key: string; m: Message }
  | { t: "text"; key: string; m: Message }
  | { t: "thinking"; key: string; m: Message }
  | { t: "tool"; key: string; use: Message; result?: Message; children: Message[] }
  | { t: "result"; key: string; m: Message; files: FileChange[] }
  | { t: "system"; key: string; m: Message };

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function changeOf(m: Message): FileChange | null {
  const tool = m.tool;
  if (!tool || !EDIT_TOOLS.has(tool.name)) return null;
  const i = tool.input ?? {};
  const path = String(i.file_path ?? i.notebook_path ?? "");
  if (!path) return null;
  if (tool.name === "Write") return { path, add: lineCount(i.content), del: 0, created: true };
  if (tool.name === "MultiEdit" && Array.isArray(i.edits)) {
    let add = 0;
    let del = 0;
    for (const e of i.edits as { old_string?: string; new_string?: string }[]) {
      add += lineCount(e.new_string);
      del += lineCount(e.old_string);
    }
    return { path, add, del, created: false };
  }
  return { path, add: lineCount(i.new_string ?? i.new_source), del: lineCount(i.old_string), created: false };
}

export type ToolItem = Extract<Item, { t: "tool" }>;
export type Block = Exclude<Item, ToolItem> | ToolItem | { t: "tools"; key: string; tools: ToolItem[] };

/** Appels d'outils consécutifs (sans texte entre eux) → un seul bloc repliable « N actions ». */
export function groupTools(items: Item[]): Block[] {
  const out: Block[] = [];
  let run: ToolItem[] = [];
  const flush = () => {
    if (run.length >= 2) out.push({ t: "tools", key: `g-${run[0].key}`, tools: run });
    else out.push(...run);
    run = [];
  };
  for (const it of items) {
    if (it.t === "tool") run.push(it);
    else {
      flush();
      out.push(it);
    }
  }
  flush();
  return out;
}

/**
 * v0.9 : images (et v0.12 : vidéos) affichables d'un élément (outil : appel + résultat), sans doublon.
 * Ancien historique : une image rendue puis relue par Read apparaissait deux fois (chemin + copie lue) →
 * on garde seulement la copie lue (le fichier a pu être écrasé ou supprimé depuis).
 */
export function imagesOf(...ms: (Message | undefined)[]): Media[] {
  const readPaths = new Set<string>();
  for (const m of ms) {
    const fp = m?.kind === "tool_use" && m.tool?.name === "Read" ? m.tool.input?.file_path : undefined;
    if (typeof fp === "string") readPaths.add(fp);
  }
  const seen = new Set<string>();
  const out: Media[] = [];
  for (const m of ms) {
    for (const img of [...(m?.images ?? []), ...(m?.videos ?? [])] as Media[]) {
      const k = img.url || img.path;
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(img);
    }
  }
  if (readPaths.size && out.length > 1) {
    const hasCopy = out.some((x) => x.path?.includes("/.agent-hub/uploads/"));
    if (hasCopy) return out.filter((x) => !(x.path && readPaths.has(x.path)));
  }
  return out;
}

/** Transforme l'historique brut en éléments affichables : outil + résultat appariés, sous-agents regroupés, bilan de fichiers par tour. */
export function buildItems(msgs: Message[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Extract<Item, { t: "tool" }>>();
  let turnFiles = new Map<string, FileChange>();

  for (const m of msgs) {
    // Message de sous-agent : rattaché à l'appel Agent/Task parent
    if (m.parentToolUseId) {
      const parent = tools.get(m.parentToolUseId);
      if (parent) {
        parent.children.push(m);
        continue;
      }
    }
    switch (m.kind) {
      case "text":
        if (m.role === "user") {
          items.push({ t: "user", key: m.id, m });
          turnFiles = new Map();
        } else if (m.text || m.images?.length) items.push({ t: "text", key: m.id, m });
        break;
      case "thinking":
        if (m.text) items.push({ t: "thinking", key: m.id, m });
        break;
      case "tool_use": {
        if (!m.tool) break;
        const it: Extract<Item, { t: "tool" }> = { t: "tool", key: m.id, use: m, children: [] };
        tools.set(m.tool.toolUseId, it);
        items.push(it);
        break;
      }
      case "tool_result": {
        const id = m.toolResult?.toolUseId;
        const it = id ? tools.get(id) : undefined;
        if (it) {
          it.result = m;
          if (!m.toolResult?.isError) {
            const c = changeOf(it.use);
            if (c) {
              const prev = turnFiles.get(c.path);
              turnFiles.set(c.path, prev ? { path: c.path, add: prev.add + c.add, del: prev.del + c.del, created: prev.created || c.created } : c);
            }
          }
        }
        break;
      }
      case "result":
        items.push({ t: "result", key: m.id, m, files: [...turnFiles.values()] });
        turnFiles = new Map();
        break;
      case "system":
        if (m.text) items.push({ t: "system", key: m.id, m });
        break;
    }
  }
  return items;
}
