// Synchronisation hub ↔ Mac : WS + REST, application des événements au store.
import { api, ApiError, wsUrl, type Conn } from "./api/client";
import { HubSocket } from "./api/socket";
import { deviceId, refreshPushActive, resyncPush } from "./lib/push";
import { currentSessionId, onRouteChange } from "./router";
import { CONTRACT_VERSION, contractAtLeast, isSupportedContract, type CreateSessionRequest, type ImageAttachment, type Message, type PendingRequest, type ProjectConversation, type Session, type WsEvent } from "./api/types";
import { computeLastTool, mergeMessages, store, toast } from "./store";
import { isConfigured, saveSettings, type Settings } from "./settings";
import { notifyAttention } from "./lib/alert";
import { hostName, rememberPlatform } from "./lib/host";
import { tr } from "./lib/i18n";

let socket: HubSocket | null = null;
let lastServerStart: string | undefined;

function conn(): Conn {
  const { baseUrl, token } = store.get().settings;
  return { baseUrl, token };
}

function errText(e: unknown): string {
  return e instanceof ApiError ? e.message : String((e as Error)?.message ?? e);
}

export function applySettings(settings: Settings) {
  saveSettings(settings);
  const prev = store.get().settings;
  const reconnect = prev.baseUrl !== settings.baseUrl || prev.token !== settings.token || !socket;
  store.set({ settings });
  if (reconnect) start();
}

/** Épingler / désépingler un projet (réglage local). */
export function togglePin(projectId: string) {
  const s = store.get().settings;
  const pins = s.pinnedProjects ?? [];
  applySettings({ ...s, pinnedProjects: pins.includes(projectId) ? pins.filter((x) => x !== projectId) : [...pins, projectId] });
}

export function start() {
  socket?.stop();
  socket = null;
  const s = store.get().settings;
  if (!isConfigured(s)) {
    store.set({ conn: "unconfigured" });
    return;
  }
  store.set({ sessions: {}, messages: {}, loaded: {}, streams: {}, lastTool: {}, projects: [] });
  lastServerStart = undefined;
  socket = new HubSocket(wsUrl(conn()), {
    onState: (c) => store.set({ conn: c }),
    onEvent: handleEvent,
    onVisibility: sendPresence,
  });
  socket.start();
}

/** v0.8 : l'app est-elle au premier plan, sur quelle conversation (le Mac n'envoie pas de push à cet appareil si oui). */
function sendPresence() {
  if (!contractAtLeast(store.get().server?.contractVersion, 8)) return;
  socket?.sendPresence({ deviceId: deviceId(), visible: document.visibilityState === "visible", sessionId: currentSessionId() });
}
onRouteChange(sendPresence);

// ---------- chargement ----------

async function refreshAll(serverRestarted: boolean) {
  try {
    const [{ sessions }, { projects }] = await Promise.all([api.sessions(conn(), store.get().showOld), api.projects(conn())]);
    const map: Record<string, Session> = {};
    for (const s of sessions) map[s.id] = s;
    store.set(() => ({
      sessions: map,
      projects,
      ...(serverRestarted ? { messages: {}, loaded: {}, streams: {}, lastTool: {} } : {}),
    }));
    // Rattraper l'historique des sessions déjà ouvertes (CONTRACT §5.4)
    const { loaded } = store.get();
    for (const id of Object.keys(loaded)) if (loaded[id] && map[id]) void loadMessages(id, true);
    // Précharger les agents actifs : icône d'activité exacte et ouverture instantanée
    for (const s of sessions) if (!loaded[s.id] && s.status !== "done") void loadMessages(s.id);
  } catch (e) {
    toast(tr`Chargement des sessions impossible : ${errText(e)}`, "error");
  }
}

/** Tirer pour actualiser (téléphone) : reconnexion si coupé, sinon sessions, projets et conversation ouverte relus. */
export async function refreshNow() {
  if (store.get().conn !== "connected") {
    start();
    return;
  }
  await refreshAll(false);
  const id = currentSessionId();
  if (id) await loadMessages(id, true);
  void refreshUsage();
}

const loading = new Set<string>();

/** Charge l'historique d'une session. incremental = seulement après le dernier seq connu. */
export async function loadMessages(sessionId: string, incremental = false) {
  if (loading.has(sessionId)) return;
  loading.add(sessionId);
  try {
    const existing = store.get().messages[sessionId] ?? [];
    let after = incremental && existing.length ? existing[existing.length - 1].seq : 0;
    const all: Message[] = [];
    for (;;) {
      const r = await api.messages(conn(), sessionId, after, 2000);
      all.push(...r.messages);
      if (!r.hasMore || r.messages.length === 0) break;
      after = r.messages[r.messages.length - 1].seq;
    }
    store.set((st) => {
      const merged = mergeMessages(st.messages[sessionId], all);
      return {
        messages: { ...st.messages, [sessionId]: merged },
        loaded: { ...st.loaded, [sessionId]: true },
        lastTool: { ...st.lastTool, [sessionId]: computeLastTool(merged) },
      };
    });
  } catch (e) {
    toast(tr`Historique indisponible : ${errText(e)}`, "error");
  } finally {
    loading.delete(sessionId);
  }
}

export function ensureLoaded(sessionId: string) {
  if (!store.get().loaded[sessionId]) void loadMessages(sessionId);
}

// ---------- événements WS ----------

function patchSession(id: string, fn: (s: Session) => Session) {
  store.set((st) => {
    const s = st.sessions[id];
    return s ? { sessions: { ...st.sessions, [id]: fn(s) } } : {};
  });
}

function upsertSession(s: Session) {
  store.set((st) => ({ sessions: { ...st.sessions, [s.id]: s } }));
}

function addPending(r: PendingRequest) {
  patchSession(r.sessionId, (s) =>
    s.pendingRequests.some((p) => p.requestId === r.requestId) ? s : { ...s, pendingRequests: [...s.pendingRequests, r] },
  );
}

function removePending(sessionId: string, requestId: string) {
  patchSession(sessionId, (s) => ({ ...s, pendingRequests: s.pendingRequests.filter((p) => p.requestId !== requestId) }));
}

function onMessage(m: Message) {
  const st = store.get();
  const existing = st.messages[m.sessionId];
  const lastSeq = existing?.length ? existing[existing.length - 1].seq : 0;
  const gap = st.loaded[m.sessionId] && m.seq > lastSeq + 1;

  store.set((s) => {
    const merged = mergeMessages(s.messages[m.sessionId], [m]);
    let streams = s.streams[m.sessionId];
    if (streams && (m.kind === "text" || m.kind === "thinking") && m.role === "assistant") {
      // le message final remplace le texte en cours de frappe (CONTRACT §5.2)
      const i = streams.findIndex((x) => x.kind === m.kind);
      if (i >= 0) streams = streams.filter((_, j) => j !== i);
    }
    const sess = s.sessions[m.sessionId];
    const preview = m.text ?? m.tool?.summary ?? m.toolResult?.content ?? "";
    return {
      messages: { ...s.messages, [m.sessionId]: merged },
      streams: { ...s.streams, [m.sessionId]: streams ?? [] },
      lastTool: { ...s.lastTool, [m.sessionId]: computeLastTool(merged) },
      sessions: sess
        ? {
            ...s.sessions,
            [m.sessionId]: {
              ...sess,
              updatedAt: m.ts > sess.updatedAt ? m.ts : sess.updatedAt,
              lastSeq: Math.max(sess.lastSeq, m.seq),
              lastMessage:
                m.kind === "result" || m.parentToolUseId
                  ? sess.lastMessage
                  : { role: m.role, kind: m.kind, text: String(preview).replace(/\s+/g, " ").slice(0, 200), ts: m.ts },
            },
          }
        : s.sessions,
    };
  });
  if (gap) void loadMessages(m.sessionId, true);
}

function handleEvent(ev: WsEvent) {
  switch (ev.type) {
    case "hello": {
      const restarted = lastServerStart !== undefined && lastServerStart !== ev.data.serverStartedAt;
      lastServerStart = ev.data.serverStartedAt;
      rememberPlatform(ev.data.platform);
      store.set({ server: ev.data });
      if (!isSupportedContract(ev.data.contractVersion))
        toast(tr`Le ${hostName()} parle le contrat v${ev.data.contractVersion}, le hub connaît jusqu'à v${CONTRACT_VERSION} : mettre le hub à jour`, "error");
      void refreshAll(restarted);
      if (contractAtLeast(ev.data.contractVersion, 9)) {
        void refreshUsage();
        void refreshEngines();
      }
      if (contractAtLeast(ev.data.contractVersion, 11)) void refreshLocalModels();
      if (contractAtLeast(ev.data.contractVersion, 8)) {
        sendPresence();
        void resyncPush(conn()).then(refreshPushActive);
      }
      break;
    }
    case "session.created":
    case "session.updated":
      upsertSession(ev.data.session);
      if (ev.type === "session.created") {
        // nouvelle session : son historique WS est complet dès le départ
        store.set((s) => ({ loaded: { ...s.loaded, [ev.data.session.id]: s.loaded[ev.data.session.id] ?? ev.data.session.lastSeq === 0 } }));
      }
      break;
    case "session.status":
      patchSession(ev.data.sessionId, (s) => ({
        ...s,
        status: ev.data.status,
        error: ev.data.error ?? (ev.data.status === "error" ? s.error : null),
        updatedAt: ev.ts,
      }));
      if (ev.data.status !== "running") store.set((s) => ({ streams: { ...s.streams, [ev.data.sessionId]: [] } }));
      if (ev.data.status === "waiting_input" && ev.data.previous === "running") {
        const sess = store.get().sessions[ev.data.sessionId];
        // session Terminal (lecture seule) : l'utilisateur est devant le Mac, pas de son ni de notification
        if (sess && sess.source !== "terminal") notifyAttention(sess, "input");
      }
      break;
    case "message":
      onMessage(ev.data.message);
      break;
    case "message.delta": {
      const { sessionId, streamId, kind, delta } = ev.data;
      store.set((s) => {
        const list = s.streams[sessionId] ?? [];
        const i = list.findIndex((x) => x.streamId === streamId);
        const next = i >= 0 ? list.map((x, j) => (j === i ? { ...x, text: x.text + delta } : x)) : [...list, { streamId, kind, text: delta }];
        return { streams: { ...s.streams, [sessionId]: next } };
      });
      break;
    }
    case "permission.request": {
      addPending(ev.data.request);
      const sess = store.get().sessions[ev.data.request.sessionId];
      if (sess) notifyAttention(sess, ev.data.request.kind === "question" ? "question" : "permission", ev.data.request.title);
      break;
    }
    case "permission.resolved":
      removePending(ev.data.sessionId, ev.data.requestId);
      break;
    case "session.done":
      break;
    case "usage.updated":
      store.set({ usage: ev.data.usage });
      break;
    case "lmstudio.updated":
      store.set({ localModels: ev.data });
      void refreshEngines(); // « chargé » et cache des modèles Hermes du lanceur
      break;
    case "error":
      toast(ev.data.message, "error");
      break;
    default:
      // événement inconnu : ignoré (CONTRACT §0)
      break;
  }
}

// ---------- actions ----------

export async function sendMessage(sessionId: string, text: string, images?: ImageAttachment[]): Promise<boolean> {
  try {
    const r = await api.sendMessage(conn(), sessionId, text, images);
    if (r.queued) toast(tr`Message mis en file : Claude le lira à la fin de l'action en cours`);
    return true;
  } catch (e) {
    toast(tr`Envoi impossible : ${errText(e)}`, "error");
    return false;
  }
}

export async function decide(
  sessionId: string,
  requestId: string,
  body: Parameters<typeof api.decide>[3],
): Promise<boolean> {
  try {
    await api.decide(conn(), sessionId, requestId, body);
    removePending(sessionId, requestId);
    return true;
  } catch (e) {
    if (e instanceof ApiError && (e.code === "conflict" || e.code === "not_found")) {
      removePending(sessionId, requestId);
      toast(tr`Cette demande a déjà été tranchée`);
      return true;
    }
    toast(tr`Réponse impossible : ${errText(e)}`, "error");
    return false;
  }
}

export async function interrupt(sessionId: string) {
  try {
    await api.interrupt(conn(), sessionId);
  } catch (e) {
    toast(tr`Interruption impossible : ${errText(e)}`, "error");
  }
}

export async function closeSession(sessionId: string) {
  try {
    const r = await api.close(conn(), sessionId);
    upsertSession(r.session);
  } catch (e) {
    toast(tr`Fermeture impossible : ${errText(e)}`, "error");
  }
}

export async function createSession(body: CreateSessionRequest): Promise<Session | null> {
  try {
    const { session } = await api.createSession(conn(), body);
    upsertSession(session);
    store.set((s) => ({ loaded: { ...s.loaded, [session.id]: true } }));
    void loadMessages(session.id, true);
    return session;
  } catch (e) {
    toast(tr`Lancement impossible : ${errText(e)}`, "error");
    return null;
  }
}

/** v0.17 : continuer ce travail avec une autre IA (nouvelle session, résumé préparé par le serveur). */
export async function continueWith(s: Session, engine: "claude" | "gemini" | "codex", instruction?: string): Promise<Session | null> {
  try {
    const { session } = await api.handoff(conn(), s.id, { engine, ...(instruction ? { prompt: instruction } : {}) });
    upsertSession(session);
    store.set((st) => ({ loaded: { ...st.loaded, [session.id]: true } }));
    void loadMessages(session.id, true);
    return session;
  } catch (e) {
    toast(tr`Passage impossible : ${errText(e)}`, "error");
    return null;
  }
}

/** v0.5 : mettre la session au premier plan sur le Mac (fenêtre Terminal). */
export async function showOnMac(sessionId: string) {
  try {
    await api.showTerminal(conn(), sessionId);
    toast(tr`Session affichée sur le ${hostName()}`);
  } catch (e) {
    toast(tr`Affichage impossible : ${errText(e)}`, "error");
  }
}

/** v0.5 : reprendre une session terminée dans un vrai terminal ; v0.15 : dans le hub là où il n'y a pas de tmux. */
export async function resumeSession(s: Session, permissionMode?: Session["permissionMode"]): Promise<Session | null> {
  return createSession({ projectPath: s.projectPath, resumeFrom: s.id, runIn: store.get().server?.features?.terminal === false ? "sdk" : "terminal", ...(permissionMode ? { permissionMode } : {}) });
}

/** v0.6 : conversations Claude Code passées d'un projet (null si indisponible). */
export async function projectConversations(projectId: string): Promise<ProjectConversation[] | null> {
  try {
    return (await api.conversations(conn(), projectId)).conversations;
  } catch {
    return null;
  }
}

/** Afficher aussi les sessions terminées de plus de 7 jours. */
export async function loadOldSessions() {
  store.set({ showOld: true });
  try {
    const { sessions } = await api.sessions(conn(), true);
    store.set((st) => {
      const map = { ...st.sessions };
      for (const s of sessions) map[s.id] = map[s.id] ?? s;
      return { sessions: map };
    });
  } catch (e) {
    toast(tr`Anciennes sessions indisponibles : ${errText(e)}`, "error");
  }
}

/** Session absente de la liste (ex. ancienne, masquée) ouverte par lien : on la demande directement. */
const fetchedOnce = new Set<string>();
export async function fetchSession(id: string) {
  if (fetchedOnce.has(id)) return;
  fetchedOnce.add(id);
  try {
    const { session } = await api.session(conn(), id);
    upsertSession(session);
  } catch {
    // inconnue : la vue affiche « n'existe plus »
  }
}

/** PATCH /api/sessions/:id (contrat v0.3) : mode de permission, titre. */
export async function updateSession(id: string, body: Parameters<typeof api.patchSession>[2]): Promise<boolean> {
  try {
    const { session } = await api.patchSession(conn(), id, body);
    upsertSession(session);
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.code === "conflict") toast(tr`Le terminal est en plein tour : réessaie quand il attend ta réponse`, "error");
    else toast(tr`Modification impossible : ${errText(e)}`, "error");
    return false;
  }
}

/** v0.9 : limites de l'abonnement Claude (refresh = relire tout de suite sur le Mac). */
export async function refreshUsage(refresh = false) {
  try {
    const { usage } = await api.usage(conn(), refresh);
    store.set({ usage });
  } catch {
    // limites indisponibles : la jauge reste masquée
  }
}

/** v0.9 : moteurs (Claude Code, Hermes · LM Studio) et modèles locaux. */
export async function refreshEngines() {
  try {
    const { engines } = await api.engines(conn());
    store.set({ engines });
  } catch {
    store.set({ engines: undefined });
  }
}

/** v0.11 : modèles de LM Studio et RAM du Mac. */
export async function refreshLocalModels() {
  try {
    store.set({ localModels: await api.lmModels(conn()) });
  } catch {
    // section masquée / message d'erreur dans la page Mac
  }
}

/** v0.11 : éjecter un modèle (libère la RAM). Renvoie "busy" si une session Hermes l'utilise (le hub demande alors de forcer). */
export async function unloadLocalModel(model: string, force = false): Promise<"ok" | "busy" | "error"> {
  try {
    const r = await api.lmUnload(conn(), { model, ...(force ? { force: true } : {}) });
    store.set({ localModels: r.state });
    void refreshEngines();
    return "ok";
  } catch (e) {
    if (e instanceof ApiError && e.code === "conflict") return "busy";
    toast(tr`Éjection impossible : ${errText(e)}`, "error");
    return "error";
  }
}

/** v0.11 : charger un modèle à l'avance (répond une fois chargé : 10 s à 2 min). */
export async function loadLocalModel(model: string, contextLength?: number): Promise<boolean> {
  try {
    const r = await api.lmLoad(conn(), { model, ...(contextLength ? { contextLength } : {}) });
    store.set({ localModels: r.state });
    // v0.13 : sans taille choisie, le Mac charge au maximum et descend s'il manque de mémoire
    if (r.reduced && r.contextLength) toast(tr`Pas assez de mémoire pour le contexte maximal : chargé avec ${Math.round(r.contextLength / 1024)}k`, "info");
    void refreshEngines();
    return true;
  } catch (e) {
    toast(tr`Chargement impossible : ${errText(e)}`, "error");
    return false;
  }
}

/** v0.9 : mettre le prompt de Hermes en cache dans LM Studio pendant que l'utilisateur tape (1ʳᵉ réponse ~90 s → ~10 s). */
export async function warmupHermes(model: string, projectPath?: string) {
  try {
    await api.hermesWarmup(conn(), { model, ...(projectPath ? { projectPath } : {}) });
    window.setTimeout(() => void refreshEngines(), 1500); // cache → "warming"
  } catch {
    // préchauffage facultatif
  }
}

export async function refreshProjects() {
  try {
    const { projects } = await api.projects(conn());
    store.set({ projects });
  } catch (e) {
    toast(tr`Projets indisponibles : ${errText(e)}`, "error");
  }
}

export async function testConnection(baseUrl: string, token: string): Promise<string> {
  const c = { baseUrl, token };
  const h = await api.health(c);
  await api.projects(c);
  return tr`OK · serveur ${h.version} · contrat v${h.contractVersion}`;
}
