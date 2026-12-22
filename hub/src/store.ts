import { useSyncExternalStore } from "react";
import type { ClaudeUsage, Engine, LocalModelsState, Message, Media, Project, Session, ToolInfo, WsEventMap } from "./api/types";
import type { SocketState } from "./api/socket";
import { loadSettings, readConnectLink, type Settings } from "./settings";

export type Stream = { streamId: string; kind: "text" | "thinking"; text: string };
export type LastTool = { tool: ToolInfo; done: boolean; isError: boolean };
export type ConnState = "unconfigured" | SocketState;
export type Toast = { id: number; text: string; tone: "info" | "error" };

export type VoicePhase = "idle" | "recording" | "transcribing" | "review" | "error";
export type VoiceState = {
  phase: VoicePhase;
  engine: "mac" | "browser";
  text: string;
  interim: string;
  target?: string; // session destinataire, ou "new" = nouvel agent
  startedAt?: number;
  level: number; // 0–1, niveau du micro
  error?: string;
};

export type State = {
  voice: VoiceState;
  /** texte à préremplir dans « Nouvel agent » (dictée) */
  newAgentPrompt?: string;
  settings: Settings;
  conn: ConnState;
  server?: WsEventMap["hello"];
  sessions: Record<string, Session>;
  messages: Record<string, Message[]>;
  /** historique complet chargé via REST (sinon seulement ce qui est arrivé par WS) */
  loaded: Record<string, boolean>;
  streams: Record<string, Stream[]>;
  lastTool: Record<string, LastTool | undefined>;
  projects: Project[];
  toasts: Toast[];
  /** inclure les sessions terminées de plus de 7 jours (?all=1, contrat v0.3) */
  showOld: boolean;
  /** v0.9 : limites de l'abonnement Claude */
  usage?: ClaudeUsage;
  /** v0.9 : moteurs disponibles (Claude Code, Hermes · LM Studio) */
  engines?: Engine[];
  /** v0.11 : modèles chargés dans LM Studio (RAM du Mac) */
  localModels?: LocalModelsState;
  /** visionneuse d'images plein écran */
  viewer?: { images: Media[]; index: number };
};

readConnectLink(); // avant de lire les réglages

let state: State = {
  voice: { phase: "idle", engine: "mac", text: "", interim: "", level: 0 },
  settings: loadSettings(),
  conn: "unconfigured",
  sessions: {},
  messages: {},
  loaded: {},
  streams: {},
  lastTool: {},
  projects: [],
  toasts: [],
  showOld: false,
};

const listeners = new Set<() => void>();

export const store = {
  get: () => state,
  set(patch: Partial<State> | ((s: State) => Partial<State>)) {
    const p = typeof patch === "function" ? patch(state) : patch;
    state = { ...state, ...p };
    for (const l of listeners) l();
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useHub<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => selector(state));
}

/** Fusionne des messages dans l'historique d'une session (dédoublonnage par seq, tri croissant). */
export function mergeMessages(existing: Message[] | undefined, incoming: Message[]): Message[] {
  if (!existing || existing.length === 0) return [...incoming].sort((a, b) => a.seq - b.seq);
  const bySeq = new Map<number, Message>();
  for (const m of existing) bySeq.set(m.seq, m);
  let changed = false;
  for (const m of incoming) {
    if (!bySeq.has(m.seq)) changed = true;
    bySeq.set(m.seq, m);
  }
  if (!changed && incoming.length === 0) return existing;
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** Dernier outil du tour en cours, recalculé à partir d'une liste de messages. */
export function computeLastTool(msgs: Message[]): LastTool | undefined {
  let last: LastTool | undefined;
  for (const m of msgs) {
    if (m.parentToolUseId) continue;
    if (m.kind === "tool_use" && m.tool) last = { tool: m.tool, done: false, isError: false };
    else if (m.kind === "tool_result" && m.toolResult && last && last.tool.toolUseId === m.toolResult.toolUseId)
      last = { ...last, done: true, isError: m.toolResult.isError };
    else if (m.role === "user" && m.kind === "text") last = undefined;
  }
  return last;
}

let toastId = 0;
export function toast(text: string, tone: Toast["tone"] = "info") {
  const id = ++toastId;
  store.set((s) => ({ toasts: [...s.toasts, { id, text, tone }] }));
  window.setTimeout(() => store.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), 5000);
}
