import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MessageDraft } from "../types.js";
import { fromAssistant, fromUser } from "../sessions/normalize.js";
import { parseImagesMarker } from "../uploads.js";

export const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

/** Dossier de transcripts d'un cwd : chaque caractère non alphanumérique devient "-". */
export function transcriptDirFor(cwd: string): string {
  return path.join(CLAUDE_PROJECTS_DIR, cwd.replace(/[^a-zA-Z0-9]/g, "-"));
}

/** Transcripts .jsonl d'un cwd, du plus récent au plus ancien. */
export function transcriptsFor(cwd: string): { file: string; sessionId: string; mtimeMs: number }[] {
  const dir = transcriptDirFor(cwd);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  return names
    .map((n) => {
      const file = path.join(dir, n);
      return { file, sessionId: n.slice(0, -6), mtimeMs: fs.statSync(file).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** "cli" (terminal), "sdk-cli" (Agent SDK)… lu dans les premières lignes ; undefined si inconnu. */
export function transcriptEntrypoint(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
      const m = line.match(/"entrypoint":"([^"]+)"/);
      if (m) return m[1];
    }
  } catch {
    /* ignoré */
  }
  return undefined;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export type TranscriptEvent =
  | { type: "messages"; drafts: MessageDraft[]; entry: any }
  | { type: "title"; title: string }
  | { type: "model"; model: string };

function userText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const t = content
      .filter((b: any) => b?.type === "text")
      .map((b: any) => b.text)
      .join("\n");
    return t || undefined;
  }
  return undefined;
}

/** Convertit une ligne de transcript en événements. */
export function parseEntry(entry: any): TranscriptEvent[] {
  if (!entry || typeof entry !== "object") return [];
  if (entry.type === "ai-title" && entry.aiTitle) return [{ type: "title", title: String(entry.aiTitle) }];
  if (entry.type === "custom-title" && entry.customTitle) return [{ type: "title", title: String(entry.customTitle) }];
  if (entry.isSidechain) return [];
  const ts = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
  if (entry.type === "assistant") {
    const out: TranscriptEvent[] = [];
    if (entry.message?.model && entry.message.model !== "<synthetic>") out.push({ type: "model", model: entry.message.model });
    const drafts = fromAssistant({ message: entry.message, parent_tool_use_id: null }).map((d) => ({ ...d, ts }));
    if (drafts.length) out.push({ type: "messages", drafts, entry });
    return out;
  }
  if (entry.type === "user") {
    if (entry.isMeta) return [];
    const content = entry.message?.content;
    const results = fromUser({ message: entry.message, parent_tool_use_id: null }).map((d) => ({ ...d, ts }));
    if (results.length) return [{ type: "messages", drafts: results, entry }];
    const text = userText(content);
    if (!text?.trim()) return [];
    const t = text.trim();
    const isSystem =
      t.startsWith("<command-") || t.startsWith("<local-command") || t.startsWith("[Request interrupted") || t.startsWith("<system-reminder>");
    let clean = t.startsWith("<command-name>") ? (t.match(/<command-name>([^<]*)<\/command-name>/)?.[1] ?? t) : t;
    // sortie d'une commande « / » (/model, /cost…) : sans les balises
    clean = clean.replace(/<\/?local-command-(stdout|stderr|caveat)>/g, "").trim();
    if (isSystem && !clean) return [];
    const withImages = isSystem ? { text: clean } : parseImagesMarker(clean);
    return [
      {
        type: "messages",
        drafts: [
          {
            role: isSystem ? "system" : "user",
            kind: isSystem ? "system" : "text",
            text: withImages.text,
            ...(withImages.images ? { images: withImages.images } : {}),
            ts,
          },
        ],
        entry,
      },
    ];
  }
  return [];
}

/** Suit un fichier .jsonl en append (lecture incrémentale, ligne partielle conservée). */
export class TranscriptTail {
  private offset = 0;
  private rest = "";
  private timer?: NodeJS.Timeout;
  private reading = false;

  constructor(
    public readonly file: string,
    private readonly onEntry: (entry: any, initial: boolean) => void,
  ) {}

  /** Lit tout l'existant (initial = true), puis suit les ajouts. */
  start(intervalMs = 700) {
    this.readNew(true);
    this.resume(intervalMs);
  }

  /** Reprend le suivi sans relire l'historique ; les nouvelles lignes sont "live". */
  resume(intervalMs = 700) {
    if (this.timer) return;
    this.readNew(false);
    this.timer = setInterval(() => this.readNew(false), intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Lecture immédiate (appelée par les hooks pour réduire la latence). */
  poke() {
    this.readNew(false);
  }

  private readNew(initial: boolean) {
    if (this.reading) return;
    this.reading = true;
    try {
      let size: number;
      try {
        size = fs.statSync(this.file).size;
      } catch {
        return;
      }
      if (size < this.offset) {
        this.offset = 0; // fichier réécrit
        this.rest = "";
      }
      if (size === this.offset) return;
      const fd = fs.openSync(this.file, "r");
      try {
        const buf = Buffer.alloc(size - this.offset);
        fs.readSync(fd, buf, 0, buf.length, this.offset);
        this.offset = size;
        const text = this.rest + buf.toString("utf8");
        const lines = text.split("\n");
        this.rest = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            this.onEntry(JSON.parse(line), initial);
          } catch {
            /* ligne invalide */
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      this.reading = false;
    }
  }
}
