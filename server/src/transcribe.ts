import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { env, loadConfig } from "./config.js";
import { listProjectBases } from "./projects.js";
import { ApiError } from "./types.js";
import { inferViaServer, startWhisperServer, whisperServerReady } from "./whisperServer.js";
import { tr } from "./i18n.js";

const run = promisify(execFile);

export const AUDIO_TYPES: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/flac": "flac",
  "video/webm": "webm", // certains navigateurs étiquettent l'audio MediaRecorder ainsi
};

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_DURATION_MS = 10 * 60 * 1000;

export function extForMime(mime: string | undefined): string | undefined {
  if (!mime) return undefined;
  return AUDIO_TYPES[mime.split(";")[0].trim().toLowerCase()];
}

/** Jargon fréquent dans des instructions à Claude Code : oriente whisper (ex. « README » au lieu de « READM »). */
const DEFAULT_VOCAB = [
  "Claude", "Claude Code", "API", "README", "CLAUDE.md", "commit", "push", "pull request", "merge", "rebase", "branche",
  "npm", "pnpm", "TypeScript", "JavaScript", "React", "Node", "Next.js", "Vite", "Tailwind", "hook", "endpoint",
  "WebSocket", "JSON", "logs", "build", "déploiement", "refactorise", "tests unitaires", "tmux", "Docker", "SQL",
];

/** Prompt initial de whisper : vocabulaire par défaut + config + noms des projets (≈ 200 tokens max). */
export function vocabularyPrompt(lang = "fr"): string {
  let projects: string[] = [];
  try {
    projects = listProjectBases().map((p) => p.name);
  } catch {
    /* config illisible */
  }
  const terms = [...new Set([...loadConfig().transcribeVocabulary, ...projects.slice(0, 40), ...DEFAULT_VOCAB])];
  // le prompt est dans la langue dictée : sinon whisper a tendance à traduire
  let prompt = lang === "fr" ? "Instructions dictées à un assistant de programmation. Termes : " : "Instructions dictated to a coding assistant. Terms: ";
  for (const t of terms) {
    if (prompt.length + t.length > 700) break;
    prompt += `${t}, `;
  }
  return prompt.replace(/, $/, ".");
}

export type TranscribeResult = {
  text: string;
  language: string;
  durationMs: number;
  processingMs: number;
  model: string;
};

// Une transcription à la fois : whisper utilise déjà tous les cœurs / le GPU.
let chain: Promise<unknown> = Promise.resolve();

export function transcribe(audio: Buffer, ext: string, lang = "fr"): Promise<TranscribeResult> {
  const job = chain.then(() => doTranscribe(audio, ext, lang));
  chain = job.catch(() => {});
  return job;
}

async function doTranscribe(audio: Buffer, ext: string, lang: string): Promise<TranscribeResult> {
  if (!fs.existsSync(env.whisperModel)) {
    throw new ApiError(500, "internal", tr`Dictée non installée (modèle introuvable : ${env.whisperModel}). Lance « npm run voice » dans le dossier d'agenthub.`);
  }
  if (!/^(auto|[a-z]{2,3})$/.test(lang)) throw new ApiError(400, "bad_request", tr`lang invalide`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-stt-"));
  const t0 = Date.now();
  try {
    const input = path.join(dir, `input.${ext}`);
    const wav = path.join(dir, "audio.wav");
    fs.writeFileSync(input, audio);
    // Normalise tout en WAV 16 kHz mono (format attendu par whisper ; gère webm/opus des navigateurs).
    try {
      await run(env.ffmpegBin, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], {
        timeout: 60_000,
        windowsHide: true,
      });
    } catch (e) {
      throw new ApiError(415, "unsupported_media", tr`Audio illisible : ${(e as { stderr?: string }).stderr?.trim() || (e as Error).message}`);
    }
    const durationMs = Math.round(((fs.statSync(wav).size - 44) / 32000) * 1000);
    if (durationMs > MAX_DURATION_MS) throw new ApiError(413, "payload_too_large", tr`Audio trop long (10 min max)`);
    if (durationMs < 200) return { text: "", language: lang, durationMs, processingMs: Date.now() - t0, model: modelName() };

    const prompt = vocabularyPrompt(lang);
    // 1) whisper-server persistant (rapide) ; 2) repli whisper-cli.
    if (whisperServerReady()) {
      try {
        const raw = await inferViaServer(fs.readFileSync(wav), lang, prompt);
        return { text: cleanText(raw), language: lang, durationMs, processingMs: Date.now() - t0, model: modelName() };
      } catch (e) {
        console.error(`[transcribe] whisper-server en échec, repli whisper-cli : ${(e as Error).message}`);
      }
    }
    const outBase = path.join(dir, "out");
    try {
      await run(
        env.whisperBin,
        ["-m", env.whisperModel, "-f", wav, "-l", lang, "-t", String(env.whisperThreads), "-nt", "-np", "-sns", "--prompt", prompt, "-otxt", "-of", outBase],
        { timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      );
    } catch (e) {
      throw new ApiError(500, "internal", tr`whisper a échoué : ${(e as { stderr?: string }).stderr?.trim().slice(-500) || (e as Error).message}`);
    }
    const raw = fs.readFileSync(`${outBase}.txt`, "utf8");
    return { text: cleanText(raw), language: lang, durationMs, processingMs: Date.now() - t0, model: modelName() };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function modelName() {
  return path.basename(env.whisperModel).replace(/\.bin$/, "");
}

/** Supprime les annotations non vocales ([Musique], (rires)…) et normalise les espaces. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\((?:musique|rires?|applaudissements|silence|bruit[s]?|music|laughs?|applause)[^)]*\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Démarre whisper-server puis le préchauffe (shaders Metal) avec 1 s de silence. */
export async function warmupWhisper(log: (m: string) => void) {
  if (!fs.existsSync(env.whisperModel) || !fs.existsSync(env.whisperBin)) {
    log(tr`Dictée non installée (facultatif : \`npm run voice\` à la racine d'agenthub)`);
    return;
  }
  await startWhisperServer(log);
  for (let i = 0; i < 150 && !whisperServerReady(); i++) await new Promise((r) => setTimeout(r, 200));
  const samples = 16000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  try {
    const r = await transcribe(wav, "wav");
    log(tr`Whisper prêt (${r.model}, préchauffage ${r.processingMs} ms)`);
  } catch (e) {
    log(tr`Préchauffage whisper échoué : ${(e as Error).message}`);
  }
}

/** La dictée est-elle installée (programme, modèle, ffmpeg) ? */
export function transcribeInstalled(): boolean {
  return fs.existsSync(env.whisperBin) && fs.existsSync(env.whisperModel) && fs.existsSync(env.ffmpegBin);
}
