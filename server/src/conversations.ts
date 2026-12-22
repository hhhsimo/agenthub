import fs from "node:fs";
import path from "node:path";
import { allSessions } from "./store.js";
import type { MessageDraft } from "./types.js";
import { liveTmuxSession } from "./tmux/monitor.js";
import { liveTerminalByClaude } from "./tmux/terminals.js";
import { CLAUDE_PROJECTS_DIR, parseEntry, transcriptsFor } from "./tmux/transcript.js";
import { tr } from "./i18n.js";

/** §2 v0.6 — conversations Claude Code passées d'un dossier, depuis ~/.claude/projects. */

export type Conversation = {
  claudeSessionId: string;
  title: string;
  startedAt: string;
  updatedAt: string;
  messageCount: number;
  sessionId?: string;
  open?: boolean;
};

type Summary = { title?: string; firstPrompt?: string; startedAt?: string; messageCount: number; cwd?: string };
const summaries = new Map<string, { mtimeMs: number; size: number; summary: Summary }>();

/** Résumé d'un transcript (mis en cache tant que le fichier ne change pas). */
function summarize(file: string, stat: fs.Stats): Summary {
  const cached = summaries.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.summary;
  const summary: Summary = { messageCount: 0 };
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return summary;
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!summary.startedAt && typeof entry.timestamp === "string") summary.startedAt = entry.timestamp;
    if (!summary.cwd && typeof entry.cwd === "string") summary.cwd = entry.cwd;
    for (const ev of parseEntry(entry)) {
      if (ev.type === "title") summary.title = ev.title;
      else if (ev.type === "messages") {
        for (const d of ev.drafts) {
          if (d.kind !== "text" || (d.role !== "user" && d.role !== "assistant")) continue;
          summary.messageCount++;
          if (d.role === "user" && !summary.firstPrompt && d.text) summary.firstPrompt = d.text.replace(/\s+/g, " ").slice(0, 80);
        }
      }
    }
  }
  summaries.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
  return summary;
}

/** Une conversation est-elle déjà ouverte quelque part (terminal, tmux, session hub active) ? */
export function conversationOpen(claudeSessionId: string): boolean {
  if (liveTmuxSession(claudeSessionId) || liveTerminalByClaude(claudeSessionId)) return true;
  return allSessions().some((s) => s.claudeSessionId === claudeSessionId && s.status !== "done");
}

export function listConversations(projectPath: string, limit: number): Conversation[] {
  const hub = new Map<string, { id: string; updatedAt: string }>();
  for (const s of allSessions()) {
    if (!s.claudeSessionId) continue;
    const prev = hub.get(s.claudeSessionId);
    if (!prev || s.updatedAt > prev.updatedAt) hub.set(s.claudeSessionId, { id: s.id, updatedAt: s.updatedAt });
  }
  const out: Conversation[] = [];
  for (const t of transcriptsFor(projectPath)) {
    if (out.length >= limit) break;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(t.file);
    } catch {
      continue;
    }
    const sum = summarize(t.file, stat);
    if (sum.messageCount === 0) continue; // conversation vide (claude ouvert puis fermé)
    out.push({
      claudeSessionId: t.sessionId,
      title: (sum.title ?? sum.firstPrompt ?? tr`(sans titre)`).slice(0, 80),
      startedAt: sum.startedAt ?? stat.birthtime.toISOString(),
      updatedAt: stat.mtime.toISOString(),
      messageCount: sum.messageCount,
      ...(hub.get(t.sessionId) ? { sessionId: hub.get(t.sessionId)!.id } : {}),
      ...(conversationOpen(t.sessionId) ? { open: true } : {}),
    });
  }
  return out;
}

/** Messages d'un transcript, pour les afficher dans une session reprise (les 1 000 derniers au plus). */
export function readConversation(file: string): { drafts: MessageDraft[]; title?: string } {
  const drafts: MessageDraft[] = [];
  let title: string | undefined;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      for (const ev of parseEntry(JSON.parse(line))) {
        if (ev.type === "title") title = ev.title;
        else if (ev.type === "messages") drafts.push(...ev.drafts);
      }
    } catch {
      /* ligne en cours d'écriture */
    }
  }
  const first = drafts.find((d) => d.role === "user" && d.kind === "text" && d.text)?.text?.replace(/\s+/g, " ").slice(0, 80);
  return { drafts: drafts.slice(-1000), title: title ?? first };
}

/** Retrouve le transcript d'une conversation (tous dossiers) et son cwd. */
export function findConversation(claudeSessionId: string): { file: string; cwd?: string } | undefined {
  if (!/^[0-9a-f-]{36}$/i.test(claudeSessionId)) return undefined;
  let dirs: fs.Dirent[] = [];
  try {
    dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return undefined; // Claude Code jamais utilisé sur cette machine
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = path.join(CLAUDE_PROJECTS_DIR, d.name, `${claudeSessionId}.jsonl`);
    try {
      const stat = fs.statSync(file);
      return { file, cwd: summarize(file, stat).cwd };
    } catch {
      /* pas dans ce dossier */
    }
  }
  return undefined;
}
