import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { env } from "./config.js";
import type { Message, MessageDraft, MessagePreview, Session } from "./types.js";
import { detectImages, detectVideos, videosInText } from "./agentImages.js";
import { tr } from "./i18n.js";

/**
 * Persistance simple sur disque :
 *  - data/sessions.json            : métadonnées des sessions (sans les demandes en attente)
 *  - data/messages/<sessionId>.jsonl : un Message par ligne
 * Tout est aussi gardé en mémoire (volumes faibles : usage perso).
 */

const sessionsFile = path.join(env.dataDir, "sessions.json");
const messagesDir = path.join(env.dataDir, "messages");
fs.mkdirSync(messagesDir, { recursive: true });

const sessions = new Map<string, Session>();
const messages = new Map<string, Message[]>();

function messagesFile(id: string) {
  return path.join(messagesDir, `${id}.jsonl`);
}

export function loadStore(): Session[] {
  if (fs.existsSync(sessionsFile)) {
    try {
      const list = JSON.parse(fs.readFileSync(sessionsFile, "utf8")) as Session[];
      for (const s of list) sessions.set(s.id, { ...s, pendingRequests: [] });
    } catch (e) {
      console.error(`[store] sessions.json illisible : ${(e as Error).message}`);
    }
  }
  return [...sessions.values()];
}

let saveTimer: NodeJS.Timeout | undefined;
export function saveSessionsSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    saveSessionsNow();
  }, 300);
}

export function saveSessionsNow() {
  const list = [...sessions.values()].filter((s) => s.source === "sdk").map((s) => ({ ...s, pendingRequests: [] }));
  const tmp = `${sessionsFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, sessionsFile);
}

export function putSession(s: Session) {
  sessions.set(s.id, s);
  saveSessionsSoon();
}

export function getSession(id: string): Session | undefined {
  return sessions.get(id);
}

export function allSessions(): Session[] {
  return [...sessions.values()];
}

function loadMessages(id: string): Message[] {
  let list = messages.get(id);
  if (list) return list;
  list = [];
  const f = messagesFile(id);
  if (fs.existsSync(f)) {
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        list.push(JSON.parse(line));
      } catch {
        /* ligne corrompue : ignorée */
      }
    }
  }
  // v0.12 : vidéos annoncées avant la v0.12 (relu une fois par chargement, non réécrit sur disque)
  const cwd = sessions.get(id)?.projectPath;
  if (cwd) {
    for (const m of list) {
      if (m.role !== "assistant" || m.kind !== "text" || m.videos || !m.text) continue;
      try {
        const v = videosInText(m.text, cwd);
        if (v.length) m.videos = v;
      } catch {
        /* au mieux */
      }
    }
  }
  messages.set(id, list);
  return list;
}

export function getMessages(id: string, after = 0, limit = 500): { messages: Message[]; lastSeq: number; hasMore: boolean } {
  const list = loadMessages(id);
  const filtered = list.filter((m) => m.seq > after);
  return {
    messages: filtered.slice(0, limit),
    lastSeq: list.at(-1)?.seq ?? 0,
    hasMore: filtered.length > limit,
  };
}

export function preview(m: Message): MessagePreview {
  let text = "";
  if (m.kind === "tool_use") text = m.tool?.summary ?? "";
  else if (m.kind === "tool_result") text = m.toolResult?.content ?? "";
  else if (m.kind === "result") text = m.result?.subtype === "success" ? tr`Tour terminé` : tr`Fin : ${m.result?.subtype}`;
  else text = m.text ?? "";
  // Claude Code : fin d'une tâche de fond, texte collé dans le terminal → aperçu lisible (notifications, liste)
  if (text.trimStart().startsWith("<task-notification>")) {
    const what = text.match(/<summary>[^"]*"([^"]+)"/)?.[1];
    text = tr`Tâche de fond terminée${what ? ` : ${what}` : ""}`;
  }
  text = text.replace(/<pasted_content id="[^"]*">\s*([\s\S]*?)<\/pasted_content id="[^"]*">/g, (_m, body: string) => tr`[Texte collé] ${body}`);
  text = text.replace(/\s+/g, " ").trim().slice(0, 200);
  return { role: m.role, kind: m.kind, text, ts: m.ts };
}

/** Ajoute un message à une session (attribue id, seq, ts) et met à jour lastSeq/lastMessage. */
export function appendMessage(session: Session, draft: MessageDraft, persist = true): Message {
  const list = loadMessages(session.id);
  // v0.9 (§7 septies) : images produites ou citées par l'agent.
  let images = draft.images;
  let videos = draft.videos;
  try {
    const found = detectImages(draft, session.projectPath, list);
    images = found !== undefined ? found : draft.images; // [] = image déjà montrée (v0.12)
    videos = detectVideos(draft, session.projectPath, list) ?? draft.videos;
  } catch {
    /* détection au mieux */
  }
  const { images: _i, videos: _v, ...rest } = draft;
  const msg: Message = {
    ...rest,
    ...(images?.length ? { images } : {}),
    ...(videos?.length ? { videos } : {}),
    id: randomUUID(),
    sessionId: session.id,
    seq: (list.at(-1)?.seq ?? 0) + 1,
    ts: draft.ts ?? new Date().toISOString(),
  };
  list.push(msg);
  if (persist) fs.appendFileSync(messagesFile(session.id), JSON.stringify(msg) + "\n");
  session.lastSeq = msg.seq;
  session.updatedAt = msg.ts;
  // Les messages de sous-agents et les "result" ne remplacent pas l'aperçu.
  if (!msg.parentToolUseId && msg.kind !== "result" && msg.kind !== "thinking") session.lastMessage = preview(msg);
  saveSessionsSoon();
  return msg;
}
