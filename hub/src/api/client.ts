import type {
  ClaudeUsage,
  EffortLevel,
  EngineId,
  LocalModelsState,
  Engine,
  CreateSessionRequest,
  Display,
  MacApp,
  OpenRequest,
  ScreenWindow,
  ErrorCode,
  Health,
  ImageAttachment,
  Message,
  PendingRequest,
  PermissionDecisionRequest,
  PermissionMode,
  Project,
  ProjectConversation,
  Session,
  SystemInfo,
  TerminalScreen,
} from "./types";
import { hostName } from "../lib/host";
import { lang, tr } from "../lib/i18n";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode | "network",
    message: string,
  ) {
    super(message);
  }
}

export type Conn = { baseUrl: string; token: string };

async function request<T>(conn: Conn, method: string, path: string, body?: unknown, timeoutMs = 15000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(conn.baseUrl + path, {
      method,
      headers: {
        Authorization: `Bearer ${conn.token}`,
        "Accept-Language": lang, // les messages du serveur dans la langue de l'app
        ...(body !== undefined && !(body instanceof Blob) ? { "Content-Type": "application/json" } : {}),
        ...(body instanceof Blob ? { "Content-Type": body.type || "application/octet-stream" } : {}),
      },
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    const aborted = (e as Error).name === "AbortError";
    throw new ApiError(0, "network", aborted ? tr`Le ${hostName()} ne répond pas (délai dépassé)` : tr`Impossible de joindre le ${hostName()}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    // corps non JSON
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: ErrorCode; message?: string } } | undefined)?.error;
    throw new ApiError(res.status, err?.code ?? "internal", err?.message ?? tr`Erreur HTTP ${res.status}`);
  }
  return json as T;
}

export const api = {
  health: (conn: Conn) => request<Health>(conn, "GET", "/api/health", undefined, 5000),
  projects: (conn: Conn) => request<{ projects: Project[] }>(conn, "GET", "/api/projects"),
  system: (conn: Conn) => request<SystemInfo>(conn, "GET", "/api/system"),
  sessions: (conn: Conn, all = false) => request<{ sessions: Session[] }>(conn, "GET", `/api/sessions${all ? "?all=1" : ""}`),
  patchSession: (conn: Conn, id: string, body: { permissionMode?: PermissionMode; title?: string; model?: string; effort?: EffortLevel; reasoning?: string }) =>
    request<{ session: Session }>(conn, "PATCH", `/api/sessions/${encodeURIComponent(id)}`, body),
  session: (conn: Conn, id: string) => request<{ session: Session }>(conn, "GET", `/api/sessions/${encodeURIComponent(id)}`),
  createSession: (conn: Conn, body: CreateSessionRequest) => request<{ session: Session }>(conn, "POST", "/api/sessions", body),
  handoff: (conn: Conn, id: string, body: { engine: EngineId; prompt?: string }) =>
    request<{ session: Session }>(conn, "POST", `/api/sessions/${encodeURIComponent(id)}/handoff`, body, 30000),
  messages: (conn: Conn, id: string, after = 0, limit = 500) =>
    request<{ messages: Message[]; lastSeq: number; hasMore: boolean }>(
      conn,
      "GET",
      `/api/sessions/${encodeURIComponent(id)}/messages?after=${after}&limit=${limit}`,
    ),
  sendMessage: (conn: Conn, id: string, text: string, images?: ImageAttachment[]) =>
    request<{ accepted: true; queued: boolean }>(conn, "POST", `/api/sessions/${encodeURIComponent(id)}/messages`, images?.length ? { text, images } : { text }, images?.length ? 60000 : undefined),
  decide: (conn: Conn, id: string, requestId: string, body: PermissionDecisionRequest) =>
    request<{ ok: true; request: PendingRequest; decision: "allow" | "deny" }>(
      conn,
      "POST",
      `/api/sessions/${encodeURIComponent(id)}/permissions/${encodeURIComponent(requestId)}`,
      body,
    ),
  interrupt: (conn: Conn, id: string) => request<{ ok: true }>(conn, "POST", `/api/sessions/${encodeURIComponent(id)}/interrupt`, {}),
  conversations: (conn: Conn, projectId: string, limit = 20) =>
    request<{ conversations: ProjectConversation[] }>(conn, "GET", `/api/projects/${encodeURIComponent(projectId)}/conversations?limit=${limit}`),
  screen: (conn: Conn, id: string, lines = 0) =>
    request<TerminalScreen>(conn, "GET", `/api/sessions/${encodeURIComponent(id)}/screen${lines ? `?lines=${lines}` : ""}`, undefined, 5000),
  keys: (conn: Conn, id: string, keys: string[]) => request<{ ok: true }>(conn, "POST", `/api/sessions/${encodeURIComponent(id)}/keys`, { keys }),
  showTerminal: (conn: Conn, id: string) => request<{ ok: true }>(conn, "POST", `/api/sessions/${encodeURIComponent(id)}/terminal`, {}),
  close: (conn: Conn, id: string) => request<{ ok: true; session: Session }>(conn, "DELETE", `/api/sessions/${encodeURIComponent(id)}`),
  // v0.9 : moteurs, limites Claude
  engines: (conn: Conn) => request<{ engines: Engine[] }>(conn, "GET", "/api/engines"),
  hermesWarmup: (conn: Conn, body: { model?: string; projectPath?: string }) =>
    request<{ ok: true; model: string; started: boolean }>(conn, "POST", "/api/engines/hermes/warmup", body),
  usage: (conn: Conn, refresh = false) => request<{ usage: ClaudeUsage }>(conn, "GET", `/api/usage${refresh ? "?refresh=1" : ""}`, undefined, 20000),
  // v0.11 : modèles chargés dans LM Studio
  lmModels: (conn: Conn) => request<LocalModelsState>(conn, "GET", "/api/lmstudio/models"),
  lmUnload: (conn: Conn, body: { model: string; instanceId?: string; force?: boolean }) =>
    request<{ ok: true; unloaded: string[]; state: LocalModelsState }>(conn, "POST", "/api/lmstudio/models/unload", body, 30000),
  // répond une fois le modèle chargé : 10 s à 2 min
  lmLoad: (conn: Conn, body: { model: string; contextLength?: number }) =>
    request<{ ok: true; state: LocalModelsState; contextLength?: number; reduced?: boolean }>(conn, "POST", "/api/lmstudio/models/load", body, 300000),
  // v0.8 : notifications Web Push
  pushVapid: (conn: Conn) => request<{ publicKey: string }>(conn, "GET", "/api/push/vapid"),
  pushSubscribe: (conn: Conn, body: { subscription: PushSubscriptionJSON; deviceId: string; label?: string }) =>
    request<{ ok: true }>(conn, "POST", "/api/push/subscriptions", body),
  pushUnsubscribe: (conn: Conn, endpoint: string) => request<{ ok: true }>(conn, "DELETE", "/api/push/subscriptions", { endpoint }),
  pushTest: (conn: Conn, endpoint: string) => request<{ ok: true }>(conn, "POST", "/api/push/test", { endpoint }, 20000),
  transcribe: (conn: Conn, audio: Blob, lang = "fr", timeoutMs = 120000) =>
    request<{ text: string; language: string; durationMs: number; processingMs: number; model: string }>(
      conn,
      "POST",
      `/api/transcribe?lang=${encodeURIComponent(lang)}`,
      audio,
      timeoutMs,
    ),
};

/** GET qui renvoie une image (capture d'écran) : le token reste dans le header, jamais dans une URL d'<img>. */
async function requestBlob(conn: Conn, path: string, timeoutMs = 15000): Promise<Blob> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(conn.baseUrl + path, { headers: { Authorization: `Bearer ${conn.token}`, "Accept-Language": lang }, signal: ctrl.signal, cache: "no-store" });
  } catch (e) {
    const aborted = (e as Error).name === "AbortError";
    throw new ApiError(0, "network", aborted ? tr`Le ${hostName()} ne répond pas (délai dépassé)` : tr`Impossible de joindre le ${hostName()}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    let err: { code?: ErrorCode; message?: string } | undefined;
    try {
      err = ((await res.json()) as { error?: typeof err }).error;
    } catch {
      // corps non JSON
    }
    throw new ApiError(res.status, err?.code ?? "internal", err?.message ?? tr`Erreur HTTP ${res.status}`);
  }
  return res.blob();
}

/** v0.9 : image du Mac (fichier produit/cité par l'agent ou joint), token dans le header. */
export const fileApi = {
  image: (conn: Conn, path: string, maxWidth?: number) =>
    requestBlob(conn, `/api/files?path=${encodeURIComponent(path)}${maxWidth ? `&maxWidth=${Math.round(maxWidth)}` : ""}`, 30000),
};

export const screenApi = {
  displays: (conn: Conn) => request<{ displays: Display[] }>(conn, "GET", "/api/screen/displays"),
  windows: (conn: Conn) => request<{ windows: ScreenWindow[] }>(conn, "GET", "/api/screen/windows"),
  shot: (conn: Conn, target: { display?: number; window?: number }, maxWidth = 1600, quality = 70) => {
    const q = new URLSearchParams({ maxWidth: String(maxWidth), quality: String(quality) });
    if (target.window !== undefined) q.set("window", String(target.window));
    else if (target.display !== undefined) q.set("display", String(target.display));
    return requestBlob(conn, `/api/screen/shot?${q}`);
  },
  apps: (conn: Conn) => request<{ apps: MacApp[] }>(conn, "GET", "/api/apps"),
  open: (conn: Conn, body: OpenRequest) => request<{ ok: true }>(conn, "POST", "/api/open", body),
};

export function wsUrl(conn: Conn): string {
  return conn.baseUrl.replace(/^http/i, "ws") + "/ws?token=" + encodeURIComponent(conn.token);
}
