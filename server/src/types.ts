// Types du contrat — voir ../../docs/API.md. Toute modification ici doit suivre le contrat.

export const CONTRACT_VERSION = "0.17";

/** v0.15 — ce que cette machine sait faire (macOS et Windows n'offrent pas la même chose). */
export type HostInfo = {
  platform: "darwin" | "win32" | "linux";
  features: {
    /** Lancer / piloter Claude Code dans un vrai terminal (tmux). */
    terminal: boolean;
    /** Voir l'écran, les fenêtres, lancer des applis. */
    screen: boolean;
    /** Dictée installée (whisper.cpp + modèle + ffmpeg). */
    transcribe: boolean;
  };
};

export type ErrorCode =
  | "unauthorized"
  | "not_found"
  | "bad_request"
  | "project_not_allowed"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media"
  | "not_supported"
  | "permission_required"
  | "internal";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export type Project = {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  gitBranch?: string;
  activeSessions: number;
  git?: boolean;
  group?: string;
  lastActivityAt?: string;
  lastClaudeAt?: string;
  claudeConversations?: number;
  agents?: { engine: "claude" | "gemini" | "codex"; conversations: number; lastAt?: string }[]; // v0.17
  stack?: string[];
  hasClaudeMd?: boolean;
};

/** IA que le serveur sait piloter. */
export type EngineId = "claude" | "gemini" | "codex" | "hermes";
export const ENGINE_IDS: EngineId[] = ["claude", "gemini", "codex", "hermes"];

export type SessionStatus = "running" | "waiting_permission" | "waiting_input" | "done" | "error";
export type PermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions" | "auto";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORT_LEVELS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
export const PERMISSION_MODES: PermissionMode[] = ["default", "acceptEdits", "plan", "bypassPermissions", "auto"];

export type MessageKind = "text" | "thinking" | "tool_use" | "tool_result" | "result" | "system";
export type Role = "user" | "assistant" | "tool" | "system";

export type ToolInfo = {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  summary: string;
};

export type Message = {
  id: string;
  sessionId: string;
  seq: number;
  ts: string;
  role: Role;
  kind: MessageKind;
  parentToolUseId?: string;
  text?: string;
  tool?: ToolInfo;
  toolResult?: { toolUseId: string; isError: boolean; content: string; truncated: boolean };
  images?: MessageImage[];
  videos?: MessageVideo[]; // v0.12 (§7 septies bis)
  result?: { subtype: string; durationMs: number; costUsd: number; numTurns: number };
};

export type MessageImage = { mediaType: string; path?: string; url?: string; name?: string };
export type MessageVideo = { mediaType: string; path: string; name: string; sizeBytes: number };

/** Message sans les champs attribués par le store. */
export type MessageDraft = Omit<Message, "id" | "sessionId" | "seq" | "ts"> & { ts?: string };

export type MessagePreview = { role: Role; kind: MessageKind; text: string; ts: string };

export type Question = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string; preview?: string }[];
};

export type PendingRequest = {
  requestId: string;
  sessionId: string;
  kind: "permission" | "question";
  toolName: string;
  toolUseId?: string;
  input: Record<string, unknown>;
  title: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
  canRemember: boolean;
  questions?: Question[];
  createdAt: string;
};

export type Session = {
  id: string;
  source: "sdk" | "tmux" | "terminal";
  claudeSessionId?: string;
  projectId: string;
  projectPath: string;
  title: string;
  status: SessionStatus;
  permissionMode: PermissionMode;
  model?: string;
  createdAt: string;
  updatedAt: string;
  lastMessage?: MessagePreview;
  pendingRequests: PendingRequest[];
  lastSeq: number;
  stats: { turns: number; costUsd: number };
  tmux?: { target: string; launchedByHub?: boolean };
  terminal?: { pid: number; tty?: string; app?: string };
  error?: string;
  engine?: EngineId;
  effort?: EffortLevel;
  reasoning?: string;
  hermesSessionId?: string;
  geminiConversationId?: string; // v0.17 (§7 decies)
  codexSessionId?: string; // v0.17 (§7 decies)
  context?: { usedTokens: number; sizeTokens: number };
};

export type UsageWindow = {
  kind: string;
  group: string;
  label: string;
  percent: number;
  resetsAt?: string;
  severity?: string;
  active?: boolean;
  projectedFullAt?: string;
  ratePerHour?: number;
};

export type ClaudeUsage = {
  available: boolean;
  plan?: string;
  windows: UsageWindow[];
  extraUsage?: { enabled: boolean; usedCredits?: number; monthlyLimit?: number; currency?: string };
  breakdown?: { label: string; percent: number }[];
  fetchedAt: string;
  error?: string;
};

export type DoneReason = "closed" | "process_exit" | "error";
export type ResolvedBy = "hub" | "interrupt" | "terminal";

export type WsEventMap = {
  hello: { contractVersion: string; serverVersion: string; serverStartedAt: string } & HostInfo;
  "session.created": { session: Session };
  "session.updated": { session: Session };
  "session.status": { sessionId: string; status: SessionStatus; previous: SessionStatus; error?: string };
  message: { message: Message };
  tool_use: { sessionId: string; messageId: string; tool: ToolInfo };
  "message.delta": { sessionId: string; streamId: string; kind: "text" | "thinking"; delta: string };
  "permission.request": { request: PendingRequest };
  "permission.resolved": { sessionId: string; requestId: string; decision: "allow" | "deny"; by: ResolvedBy };
  "session.done": { sessionId: string; reason: DoneReason };
  error: { sessionId?: string; code: string; message: string };
  pong: Record<string, never>;
  "usage.updated": { usage: ClaudeUsage };
  "lmstudio.updated": import("./lmstudio.js").LocalModelsState;
};

export type WsEventType = keyof WsEventMap;
