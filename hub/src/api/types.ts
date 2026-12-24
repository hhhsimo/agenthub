// Types du contrat — miroir de ../../../docs/API.md. Ne pas diverger du contrat.

export const CONTRACT_VERSION = "0.16";

/** Le hub sait parler aux serveurs 0.1 à 0.4 (ajouts compatibles). */
export function isSupportedContract(v: string): boolean {
  const [maj, min] = v.split(".").map(Number);
  // toutes les 0.x (x ≥ 1) : le Mac ne fait que des ajouts rétrocompatibles (règle du contrat)
  return maj === 0 && min >= 1;
}

/** Capacités qui dépendent de la version du serveur. */
export function contractAtLeast(v: string | undefined, min: number): boolean {
  if (!v) return false;
  const [maj, m] = v.split(".").map(Number);
  return maj > 0 || m >= min;
}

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

// ---------- v0.4 : écran & lancement ----------
export type Display = {
  id: number;
  name: string;
  main: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  scale: number;
};
export type ScreenWindow = {
  id: number;
  app: string;
  pid: number;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  displayId?: number | null;
};
export type MacApp = { name: string; path: string; running: boolean };
export type OpenRequest = { url: string } | { app: string } | { path: string; app?: string };

export type Project = {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  gitBranch?: string | null;
  activeSessions: number;
  // v0.6 (demandé, tous optionnels) : tous les dossiers du Bureau, git ou non
  group?: string | null; // dossier parent si le projet est dans un dossier « groupe »
  git?: boolean;
  lastActivityAt?: string | null;
  lastClaudeAt?: string | null;
  claudeConversations?: number;
  agents?: { engine: "claude" | "gemini" | "codex"; conversations: number; lastAt?: string }[]; // v0.17 : agents déjà utilisés dans ce dossier
  stack?: string[];
  hasClaudeMd?: boolean;
};

/** v0.6 (demandé) : conversation Claude Code passée d'un projet (depuis les transcripts). */
export type ProjectConversation = {
  claudeSessionId: string;
  title: string;
  startedAt: string;
  updatedAt: string;
  messageCount: number;
  sessionId?: string | null; // Session hub si connue
  open?: boolean; // déjà ouverte (Terminal, tmux, hub) : la reprise renverrait 409
};

export type SessionStatus = "running" | "waiting_permission" | "waiting_input" | "done" | "error";
export type PermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions" | "auto"; // "auto" : v0.5 (demandé)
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
  parentToolUseId?: string | null;
  text?: string | null;
  tool?: ToolInfo | null;
  toolResult?: { toolUseId: string; isError: boolean; content: string; truncated: boolean } | null;
  result?: { subtype: string; durationMs: number; costUsd: number; numTurns: number } | null;
  images?: MessageImage[] | null; // v0.7 : images jointes (user) ; v0.9 : aussi images produites/citées par l'agent
  videos?: MessageVideo[] | null; // v0.12
};

/** v0.7 / v0.9 : image d'un message. path = fichier du Mac (GET /api/files), url = image en ligne. */
export type MessageImage = { mediaType: string; path?: string | null; url?: string | null; name?: string | null };
/** v0.12 : vidéo produite ou citée par l'agent (servie par GET /api/files, avec Range). */
export type MessageVideo = { mediaType: string; path: string; name: string; sizeBytes: number };
/** Image ou vidéo affichée sous un message (vidéo : mediaType video/*). */
export type Media = MessageImage & { sizeBytes?: number };
export const isVideo = (m: { mediaType?: string | null }) => !!m.mediaType?.startsWith("video/");

// ---------- v0.9 : moteurs (Hermes + LM Studio) ----------
export type EngineId = "claude" | "hermes" | "gemini" | "codex"; // gemini (v0.15) et codex (v0.17) : toujours dans un terminal
export type EngineModel = {
  id: string;
  name: string;
  loaded: boolean;
  vision: boolean;
  contextLength?: number;
  quantization?: string;
  arch?: string;
  sizeBytes?: number;
  // moteur claude
  description?: string;
  resolvedModel?: string;
  effortLevels?: EffortLevel[];
  defaultEffort?: EffortLevel;
  fastMode?: boolean;
  // moteur hermes : prompt en cache dans LM Studio
  cache?: "warm" | "warming";
  // v0.10 : niveaux de réflexion (Hermes)
  reasoningOptions?: string[];
  defaultReasoning?: string;
};
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type Engine = {
  id: EngineId;
  name: string;
  available: boolean;
  reason?: string;
  version?: string;
  runIn: ("sdk" | "terminal")[];
  permissionModes: PermissionMode[];
  defaultPermissionMode: PermissionMode;
  defaultModel?: string;
  models?: EngineModel[];
};

// ---------- v0.11 : modèles chargés dans LM Studio ----------
export type LocalModel = {
  id: string;
  name: string;
  type: "llm" | "vlm" | "embedding" | string;
  sizeBytes: number;
  params?: string;
  quantization?: string;
  format?: string;
  loaded: boolean;
  maxContextLength?: number; // v0.13 : contexte maximal (défaut du chargement)
  instances: { id: string; contextLength?: number; ttlSeconds?: number }[];
  activeSessions: number;
  busy: boolean;
};
export type LocalModelsState = {
  running: boolean;
  reason?: string;
  memory: { totalBytes: number; usedBytes: number };
  loadedBytes: number;
  models: LocalModel[];
};

// ---------- v0.9 : limites Claude ----------
export type UsageWindow = {
  kind: string;
  group: string;
  label: string;
  percent: number;
  resetsAt?: string;
  severity?: string;
  active?: boolean;
  projectedFullAt?: string; // v0.10 : à ce rythme, pleine à cette date (avant resetsAt)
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

export type MessagePreview = { role: Role; kind: MessageKind; text: string; ts: string };

export type Question = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string; preview?: string | null }[];
};

export type PendingRequest = {
  requestId: string;
  sessionId: string;
  kind: "permission" | "question";
  toolName: string;
  toolUseId?: string | null;
  input: Record<string, unknown>;
  title: string;
  description?: string | null;
  decisionReason?: string | null;
  blockedPath?: string | null;
  canRemember: boolean;
  questions?: Question[] | null;
  createdAt: string;
};

export type Session = {
  id: string;
  source: "sdk" | "tmux" | "terminal"; // "terminal" (v0.5) : claude ouvert à la main dans Terminal hors tmux, lecture seule
  claudeSessionId?: string | null;
  projectId: string;
  projectPath: string;
  title: string;
  status: SessionStatus;
  permissionMode: PermissionMode;
  model?: string | null;
  createdAt: string;
  updatedAt: string;
  lastMessage?: MessagePreview | null;
  pendingRequests: PendingRequest[];
  lastSeq: number;
  stats: { turns: number; costUsd: number };
  tmux?: { target: string; launchedByHub?: boolean } | null; // launchedByHub : v0.5
  terminal?: { pid: number; tty?: string; app?: string } | null; // v0.5, source "terminal"
  error?: string | null;
  // v0.9
  engine?: EngineId; // absent = "claude"
  effort?: EffortLevel | null;
  reasoning?: string | null; // v0.10 : Hermes
  hermesSessionId?: string | null;
  geminiConversationId?: string | null; // v0.15
  codexSessionId?: string | null; // v0.17
  context?: { usedTokens: number; sizeTokens: number } | null;
};

/** v0.7 (demandé) : écran texte d'une session tmux (tmux capture-pane). */
export type TerminalScreen = { text: string; cols: number; rows: number; cursorX?: number; cursorY?: number; ts: string };

/** v0.7 (demandé) : image jointe à un message (base64 sans préfixe data:). */
export type ImageAttachment = { mediaType: "image/png" | "image/jpeg" | "image/webp"; data: string };

/** v0.5 : session en lecture seule dans le hub (claude ouvert à la main dans Terminal, hors tmux). */
export const isReadOnly = (s: Pick<Session, "source">) => s.source === "terminal";

export type DevPort = {
  port: number;
  address: string;
  pid: number;
  process: string;
  command?: string | null;
  cwd?: string | null;
  projectId?: string | null;
  url?: string | null;
};

export type SystemInfo = {
  hostname: string;
  uptimeSec: number;
  ts: string;
  cpu: { model: string; cores: number; usagePercent: number; loadAvg: [number, number, number] };
  memory: { totalBytes: number; usedBytes: number; usagePercent: number };
  gpu: { name: string; usagePercent: number | null };
  ports: DevPort[];
};

/** v0.15 : système de la machine et ce qu'elle sait faire (absent = serveur plus ancien, tout est supposé possible). */
export type HostInfo = { platform?: "darwin" | "win32" | "linux"; features?: { terminal: boolean; screen: boolean; transcribe: boolean } };

export type Health = { ok: true; version: string; contractVersion: string; serverTime: string } & HostInfo;

export type CreateSessionRequest = {
  projectPath: string;
  prompt?: string; // optionnel seulement avec resumeFrom
  title?: string;
  permissionMode?: PermissionMode;
  model?: string;
  runIn?: "sdk" | "terminal"; // v0.5 : "terminal" = vrai claude interactif dans tmux
  openWindow?: boolean; // v0.5, runIn "terminal" : ouvrir aussi une fenêtre Terminal (défaut true)
  resumeFrom?: string; // v0.5 : Session.id d'une session done, ou "claude:<id>" ; v0.15 : aussi avec runIn "sdk"
  images?: ImageAttachment[]; // v0.7
  engine?: EngineId; // v0.9 : "hermes" → runIn "sdk", model = id LM Studio
  effort?: EffortLevel; // v0.9 : Claude (hub et terminal)
  reasoning?: string; // v0.10 : Hermes
};

export type PermissionDecisionRequest = {
  decision: "allow" | "deny";
  message?: string;
  remember?: boolean;
  interrupt?: boolean;
  answers?: Record<string, string>;
};

export type WsEventMap = {
  hello: { contractVersion: string; serverVersion: string; serverStartedAt: string } & HostInfo;
  "session.created": { session: Session };
  "session.updated": { session: Session };
  "session.status": { sessionId: string; status: SessionStatus; previous: SessionStatus; error?: string | null };
  message: { message: Message };
  tool_use: { sessionId: string; messageId: string; tool: ToolInfo };
  "message.delta": { sessionId: string; streamId: string; kind: "text" | "thinking"; delta: string };
  "permission.request": { request: PendingRequest };
  "permission.resolved": { sessionId: string; requestId: string; decision: "allow" | "deny"; by: "hub" | "interrupt" | "terminal" };
  "session.done": { sessionId: string; reason: "closed" | "process_exit" | "error" };
  error: { sessionId?: string | null; code: string; message: string };
  pong: Record<string, never>;
  "usage.updated": { usage: ClaudeUsage }; // v0.9
  "lmstudio.updated": LocalModelsState; // v0.11
};

export type WsEvent = {
  [K in keyof WsEventMap]: { type: K; eventId: number; ts: string; data: WsEventMap[K] };
}[keyof WsEventMap];
