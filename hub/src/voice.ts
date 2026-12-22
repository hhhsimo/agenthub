// Dictée « maintenir pour parler » : MediaRecorder → POST /api/transcribe (Mac, whisper local).
// Repli : reconnaissance vocale du navigateur (Web Speech), seulement si le Mac est injoignable.
// Jamais d'envoi automatique : le texte s'affiche, modifiable, avec le choix de la session, avant l'envoi.
import { api, ApiError } from "./api/client";
import { store, toast, type VoiceState } from "./store";
import { sendMessage } from "./hub";
import { navigate } from "./router";
import { hostName } from "./lib/host";
import { tr } from "./lib/i18n";

const MIN_MS = 400;
const MAX_MS = 5 * 60 * 1000;

type SR = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type SRCtor = new () => SR;

function speechCtor(): SRCtor | undefined {
  const w = window as unknown as { SpeechRecognition?: SRCtor; webkitSpeechRecognition?: SRCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}
export const browserSpeechAvailable = () => !!speechCtor();

let stream: MediaStream | null = null;
let recorder: MediaRecorder | null = null;
let chunks: Blob[] = [];
let audioCtx: AudioContext | null = null;
let meterRaf = 0;
let maxTimer = 0;
let recog: SR | null = null;
let finalText = "";
let stopRequested = false;
let starting = false;

function setVoice(p: Partial<VoiceState>) {
  store.set((s) => ({ voice: { ...s.voice, ...p } }));
}
const voice = () => store.get().voice;

function cleanupMedia() {
  cancelAnimationFrame(meterRaf);
  window.clearTimeout(maxTimer);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  recorder = null;
  void audioCtx?.close().catch(() => {});
  audioCtx = null;
}

function startMeter(s: MediaStream) {
  try {
    audioCtx = new AudioContext();
    const src = audioCtx.createMediaStreamSource(s);
    const an = audioCtx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    let lastPush = 0;
    const tick = (t: number) => {
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += ((v - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / buf.length);
      if (t - lastPush > 80) {
        setVoice({ level: Math.min(1, rms * 4) });
        lastPush = t;
      }
      meterRaf = requestAnimationFrame(tick);
    };
    meterRaf = requestAnimationFrame(tick);
  } catch {
    // pas de vumètre, pas grave
  }
}

function pickMime(): string {
  for (const m of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return "";
}

/** Appui : démarre l'enregistrement. target = session à présélectionner. */
export async function startVoice(target?: string, forceBrowser = false) {
  const v = voice();
  if (v.phase === "recording" || v.phase === "transcribing" || starting) return;
  const useBrowser = forceBrowser || store.get().conn !== "connected";
  stopRequested = false;
  finalText = "";
  setVoice({
    phase: "recording",
    engine: useBrowser ? "browser" : "mac",
    text: "",
    interim: "",
    error: undefined,
    level: 0,
    startedAt: Date.now(),
    target: target ?? v.target,
  });

  if (useBrowser) {
    const Ctor = speechCtor();
    if (!Ctor) {
      setVoice({ phase: "error", error: tr`Le ${hostName()} est injoignable et ce navigateur n'a pas de dictée intégrée.` });
      return;
    }
    recog = new Ctor();
    recog.lang = navigator.language || "fr-FR";
    recog.continuous = true;
    recog.interimResults = true;
    recog.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      setVoice({ interim: (finalText + interim).trim() });
    };
    recog.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      setVoice({ phase: "error", error: e.error === "not-allowed" ? tr`Micro refusé : autorise-le dans le navigateur (icône à gauche de l'adresse).` : tr`Dictée du navigateur : ${e.error}` });
    };
    recog.onend = () => {
      recog = null;
      if (voice().phase !== "recording") return;
      const text = finalText.trim() || voice().interim.trim();
      if (text) setVoice({ phase: "review", text, interim: "", level: 0 });
      else setVoice({ phase: "error", error: tr`Je n'ai rien entendu.`, level: 0 });
    };
    try {
      recog.start();
    } catch {
      setVoice({ phase: "error", error: tr`Impossible de démarrer la dictée du navigateur.` });
    }
    return;
  }

  starting = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    starting = false;
    const denied = (e as DOMException)?.name === "NotAllowedError";
    setVoice({
      phase: "error",
      error: denied ? tr`Micro refusé : autorise-le dans le navigateur (icône à gauche de l'adresse), puis réessaie.` : tr`Aucun micro disponible.`,
    });
    return;
  }
  starting = false;
  // Relâché pendant la demande d'autorisation du micro : on annule
  if (stopRequested) {
    cleanupMedia();
    setVoice({ phase: "idle" });
    toast(tr`Micro prêt : maintiens le bouton pendant que tu parles`);
    return;
  }
  const mime = pickMime();
  chunks = [];
  recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = () => void transcribe(new Blob(chunks, { type: recorder?.mimeType || mime || "audio/webm" }));
  recorder.start(250);
  startMeter(stream);
  maxTimer = window.setTimeout(() => stopVoice(), MAX_MS);
}

/** Relâchement : arrête et lance la transcription. */
export function stopVoice() {
  const v = voice();
  if (starting) {
    stopRequested = true;
    return;
  }
  if (v.phase !== "recording") return;
  const held = Date.now() - (v.startedAt ?? Date.now());
  if (held < MIN_MS) {
    cancelVoice();
    toast(tr`Maintiens le bouton pendant que tu parles, puis relâche`);
    return;
  }
  if (v.engine === "browser") {
    recog?.stop();
    setVoice({ level: 0 });
    return;
  }
  if (recorder && recorder.state !== "inactive") {
    setVoice({ phase: "transcribing", level: 0 });
    recorder.stop();
  }
}

/** Langue de la dictée : celle du navigateur (« fr-CA » → « fr »). */
const spokenLang = () => (navigator.language || "fr").slice(0, 2).toLowerCase();

async function transcribe(blob: Blob) {
  cleanupMedia();
  if (voice().phase !== "transcribing") return;
  const durationMs = Date.now() - (voice().startedAt ?? Date.now());
  const { baseUrl, token } = store.get().settings;
  try {
    const r = await api.transcribe({ baseUrl, token }, blob, spokenLang(), 20000 + durationMs * 2);
    if (voice().phase !== "transcribing") return;
    // whisper renvoie parfois « . » ou « … » sur du silence ou un bruit
    if (!/[\p{L}\p{N}]/u.test(r.text)) setVoice({ phase: "error", error: tr`Je n'ai rien entendu.` });
    else setVoice({ phase: "review", text: r.text.trim() });
  } catch (e) {
    if (voice().phase !== "transcribing") return;
    const unreachable = e instanceof ApiError && (e.code === "network" || e.status >= 500);
    setVoice({
      phase: "error",
      error: unreachable
        ? tr`Le ${hostName()} n'a pas pu transcrire (${(e as ApiError).message}).`
        : tr`Transcription refusée : ${(e as Error).message}`,
    });
  }
}

export function cancelVoice() {
  recog?.abort();
  recog = null;
  if (recorder && recorder.state !== "inactive") {
    recorder.onstop = null;
    recorder.stop();
  }
  cleanupMedia();
  setVoice({ phase: "idle", text: "", interim: "", error: undefined, level: 0 });
}

export const setVoiceText = (text: string) => setVoice({ text });
export const setVoiceTarget = (target: string) => setVoice({ target });

export async function sendVoice() {
  const { text, target } = voice();
  if (!text.trim() || !target) return;
  if (target === "new") {
    store.set({ newAgentPrompt: text.trim() });
    setVoice({ phase: "idle", text: "" });
    navigate("/new");
    return;
  }
  const ok = await sendMessage(target, text.trim());
  if (ok) {
    setVoice({ phase: "idle", text: "" });
    navigate(`/s/${target}`);
  }
}
