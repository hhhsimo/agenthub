import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { UPLOAD_DIR } from "./uploads.js";
import { env, expandHome } from "./config.js";
import { HUB_HOME, IS_MAC, IS_WIN, isNetworkPath, resolveUserPath } from "./platform.js";
import { ApiError, type Message, type MessageDraft, type MessageImage, type MessageVideo } from "./types.js";
import { tr } from "./i18n.js";

/** §7 septies (v0.9) — images produites, capturées ou citées par l'agent, attachées aux messages. */

const run = promisify(execFile);

export const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  svg: "image/svg+xml",
};
const EXT = "png|jpe?g|gif|webp|heic|svg";
const MAX_PER_MESSAGE = 8;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** v0.12 (§7 septies bis) — vidéos citées par l'agent. */
export const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm" };
const VIDEO_EXT = "mp4|m4v|mov|webm";
const MAX_VIDEOS = 4;
const MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;

function mediaTypeOf(p: string): string | undefined {
  return IMAGE_TYPES[path.extname(p).slice(1).toLowerCase()];
}
export function videoTypeOf(p: string): string | undefined {
  return VIDEO_TYPES[path.extname(p).slice(1).toLowerCase()];
}

function resolveVideo(raw: string, cwd: string): { path: string; size: number } | undefined {
  const p = resolveUserPath(raw, cwd);
  if (!videoTypeOf(p) || isNetworkPath(p)) return undefined;
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size === 0 || st.size > MAX_VIDEO_BYTES) return undefined;
    return { path: p, size: st.size };
  } catch {
    return undefined;
  }
}

/** Début et caractères d'un chemin cité sans guillemets : `/…`, `~/…`, `./…`, et sous Windows `C:\…` ou `dossier\image.png`. */
const BARE_START = IS_WIN ? "(?:file:///?|[A-Za-z]:[\\\\/]|~[\\\\/]|\\.{1,2}[\\\\/])?" : "(?:file://|~/|/|\\./|\\.\\./)?";
const BARE_CHARS = IS_WIN ? "[\\w@%+~.\\\\/-]*[\\w-]" : "[\\w@%+~./-]*[\\w-]";
const bareRegex = (ext: string) => new RegExp("(?:^|[\\s(\\[:=])(" + BARE_START + BARE_CHARS + "\\.(?:" + ext + "))(?![\\w/])", "gim");

const mediaRegexes = (ext: string) => [
  new RegExp("\\]\\(\\s*<?((?:file://)?[^)>\\n]{1,400}?\\.(?:" + ext + "))>?\\s*\\)", "gi"),
  new RegExp("[`\"'«]\\s?((?:file://)?[^`\"'»\\n]{1,400}?\\.(?:" + ext + "))\\s?[`\"'»]", "gi"),
  bareRegex(ext),
];
const VIDEO_RES = mediaRegexes(VIDEO_EXT);

/** Vidéos existantes sur le Mac citées dans un texte. */
export function videosInText(text: string, cwd: string): MessageVideo[] {
  const out: MessageVideo[] = [];
  if (!text || text.length > 200_000 || !/\.(mp4|m4v|mov|webm)/i.test(text)) return out;
  const seen = new Set<string>();
  for (const re of VIDEO_RES) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (/^https?:/i.test(m[1])) continue;
      const v = resolveVideo(m[1], cwd);
      if (!v || seen.has(v.path)) continue;
      seen.add(v.path);
      out.push({ mediaType: videoTypeOf(v.path)!, path: v.path, name: path.basename(v.path), sizeBytes: v.size });
      if (out.length >= MAX_VIDEOS) return out;
    }
  }
  return out;
}

/** Empreinte du contenu (même schéma que saveBase64Image : 20 premiers caractères du sha1). */
function contentHash(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex").slice(0, 20);
}

/**
 * v0.12 : une image citée par chemin est copiée dans uploads/ (nom = empreinte) → elle reste celle du moment
 * même si l'agent écrase ou supprime le fichier ensuite.
 */
function freezeImage(p: string): string {
  if (p.startsWith(UPLOAD_DIR + path.sep)) return p;
  try {
    const buf = fs.readFileSync(p);
    const ext = path.extname(p).slice(1).toLowerCase();
    const file = path.join(UPLOAD_DIR, `${contentHash(buf)}.${ext === "jpeg" ? "jpg" : ext}`);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, buf, { mode: 0o600 });
    }
    return file;
  } catch {
    return p;
  }
}

function resolveCandidate(raw: string, cwd: string): string | undefined {
  const p = resolveUserPath(raw, cwd);
  if (!mediaTypeOf(p) || isNetworkPath(p)) return undefined;
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size === 0 || st.size > MAX_FILE_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return p;
}

const RE_QUOTED = new RegExp("[`\"'«]\\s?((?:file://)?[^`\"'»\\n]{1,400}?\\.(?:" + EXT + "))\\s?[`\"'»]", "gi");
const RE_MD = new RegExp("\\]\\(\\s*<?((?:file://)?[^)>\\n]{1,400}?\\.(?:" + EXT + "))>?\\s*\\)", "gi");
const RE_BARE = bareRegex(EXT);
const RE_URL = new RegExp("https?://[^\\s)\"'<>\\]]+?\\.(?:" + EXT + ")(?:\\?[^\\s)\"'<>\\]]*)?(?=[\\s)\"'<>\\]]|$)", "gi");

/** Images citées dans un texte : fichiers existants sur le Mac + URLs https d'images. */
export function imagesInText(text: string, cwd: string): MessageImage[] {
  const out: MessageImage[] = [];
  const seen = new Set<string>();
  const addPath = (raw: string) => {
    if (/^https?:/i.test(raw)) return;
    const p = resolveCandidate(raw, cwd);
    if (p && !seen.has(p)) {
      seen.add(p);
      const frozen = freezeImage(p);
      if (out.some((x) => x.path === frozen)) return;
      out.push({ mediaType: mediaTypeOf(p)!, path: frozen, name: path.basename(p) });
    }
  };
  if (!text || text.length > 200_000) return out;
  for (const re of [RE_MD, RE_QUOTED, RE_BARE]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      addPath(m[1]);
      if (out.length >= MAX_PER_MESSAGE) return out;
    }
  }
  RE_URL.lastIndex = 0;
  for (const m of text.matchAll(RE_URL)) {
    const url = m[0];
    if (seen.has(url) || !/^https:/i.test(url)) continue;
    seen.add(url);
    const clean = url.split("?")[0];
    out.push({ mediaType: mediaTypeOf(clean) ?? "image/png", url, name: decodeURIComponent(path.basename(clean)) });
    if (out.length >= MAX_PER_MESSAGE) break;
  }
  return out;
}

function inputStrings(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (typeof v !== "string") continue;
    if (/^(file_path|path|filePath|output|output_path|filename|command|url|image|image_path|dest|destination)$/i.test(k)) parts.push(` ${v} `);
  }
  return parts.join("\n");
}

/**
 * Images à attacher à un message assistant/tool (appelé par le store avant l'ajout).
 * Pour un tool_result, regarde aussi l'entrée du tool_use correspondant (ex. `screencapture /tmp/x.png` :
 * le fichier n'existe qu'une fois l'outil exécuté).
 */
export function detectImages(draft: MessageDraft, cwd: string, previous: Message[]): MessageImage[] | undefined {
  if (draft.role !== "assistant" && draft.role !== "tool") return undefined;
  let text = "";
  if (draft.kind === "text") text = draft.text ?? "";
  else if (draft.kind === "tool_result" && draft.toolResult) {
    text = draft.toolResult.content;
    // Image déjà renvoyée en contenu (Read d'une image…) : inutile de l'attacher une 2e fois via le chemin.
    if (!draft.images?.length) {
      const id = draft.toolResult.toolUseId;
      for (let i = previous.length - 1; i >= 0 && i >= previous.length - 200; i--) {
        const m = previous[i];
        if (m.kind === "tool_use" && m.tool?.toolUseId === id) {
          text += "\n" + inputStrings(m.tool.input);
          break;
        }
      }
    }
  } else return undefined; // tool_use : l'image (si elle existe après l'outil) est attachée à son tool_result
  if (draft.kind === "tool_result" && draft.images?.length && alreadyShown(draft, cwd, previous)) return [];
  const found = imagesInText(text, cwd);
  const merged = [...(draft.images ?? [])];
  for (const img of found) {
    if (!merged.some((m) => (m.path && m.path === img.path) || (m.url && m.url === img.url))) merged.push(img);
  }
  return merged.length ? merged.slice(0, MAX_PER_MESSAGE) : undefined;
}

/** Outil d'un tool_result (son tool_use, parmi les derniers messages). */
function toolUseOf(toolUseId: string | undefined, previous: Message[]): Message | undefined {
  if (!toolUseId) return undefined;
  for (let i = previous.length - 1; i >= 0 && i >= previous.length - 200; i--) {
    const m = previous[i];
    if (m.kind === "tool_use" && m.tool?.toolUseId === toolUseId) return m;
  }
  return undefined;
}

/**
 * v0.12 : `Read` d'une image que l'agent vient de produire (et déjà attachée, figée, dans les 40 messages
 * précédents) → ne pas la montrer une 2e fois.
 */
function alreadyShown(draft: MessageDraft, cwd: string, previous: Message[]): boolean {
  const use = toolUseOf(draft.toolResult?.toolUseId, previous);
  const fp = use?.tool?.name === "Read" ? use.tool.input?.file_path : undefined;
  if (typeof fp !== "string") return false;
  const p = resolveCandidate(fp, cwd);
  if (!p) return false;
  let hash: string;
  try {
    hash = contentHash(fs.readFileSync(p));
  } catch {
    return false;
  }
  const own = new Set((draft.images ?? []).map((i) => i.path && path.basename(i.path).slice(0, 20)));
  for (let i = previous.length - 1; i >= 0 && i >= previous.length - 40; i--) {
    for (const img of previous[i].images ?? []) {
      // même fichier (empreinte du disque) ou même image renvoyée par Read (empreinte de la copie)
      const h = img.path && path.basename(img.path).slice(0, 20);
      if (h && (h === hash || own.has(h))) return true;
    }
  }
  return false;
}

/** v0.12 : vidéos à attacher à un message assistant/tool (texte, résultat d'outil, entrée de l'outil). */
export function detectVideos(draft: MessageDraft, cwd: string, previous: Message[]): MessageVideo[] | undefined {
  if (draft.role !== "assistant" && draft.role !== "tool") return undefined;
  let text = "";
  if (draft.kind === "text") text = draft.text ?? "";
  else if (draft.kind === "tool_result" && draft.toolResult) {
    text = draft.toolResult.content + "\n" + inputStrings(toolUseOf(draft.toolResult.toolUseId, previous)?.tool?.input);
  } else return undefined;
  const v = videosInText(text, cwd);
  return v.length ? v : undefined;
}

/** Image renvoyée en base64 dans un tool_result (Read d'une image, outils MCP) → fichier (nom = hash : pas de doublon). */
export function saveBase64Image(mediaType: string, data: string): MessageImage | undefined {
  const ext = Object.entries(IMAGE_TYPES).find(([, t]) => t === mediaType)?.[0];
  if (!ext || !data) return undefined;
  try {
    const buf = Buffer.from(data, "base64");
    if (!buf.length) return undefined;
    const name = `${contentHash(buf)}.${ext === "jpeg" ? "jpg" : ext}`;
    const file = path.join(UPLOAD_DIR, name);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, buf, { mode: 0o600 });
    }
    return { mediaType, path: file, name };
  } catch {
    return undefined;
  }
}

/* ---------- GET /api/files ---------- */

const THUMB_DIR = path.join(HUB_HOME, "thumbs");

function absoluteOnly(raw: string): string {
  const p = expandHome(raw.trim());
  if (!path.isAbsolute(p) || isNetworkPath(p)) throw new ApiError(400, "bad_request", tr`path doit être un chemin absolu local`);
  return path.normalize(p);
}

/** Image réduite en JPEG : sips (macOS), sinon ffmpeg. Renvoie false si aucun outil n'est disponible. */
async function toJpeg(src: string, out: string, maxWidth: number): Promise<boolean> {
  if (IS_MAC) {
    const { stdout } = await run("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", src], { timeout: 15000 });
    const pw = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
    const args = ["-s", "format", "jpeg", "-s", "formatOptions", "80"];
    if (pw > maxWidth) args.push("--resampleWidth", String(maxWidth));
    await run("/usr/bin/sips", [...args, src, "--out", out], { timeout: 30000 });
    return true;
  }
  if (!path.isAbsolute(env.ffmpegBin) || !fs.existsSync(env.ffmpegBin)) return false;
  const scale = `scale='min(${maxWidth},iw)':-2`;
  await run(env.ffmpegBin, ["-hide_banner", "-loglevel", "error", "-y", "-i", src, "-frames:v", "1", "-vf", scale, "-q:v", "4", out], { timeout: 30000, windowsHide: true });
  return true;
}

export async function readImageFile(rawPath: unknown, rawMaxWidth: unknown): Promise<{ data: Buffer; mediaType: string }> {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw new ApiError(400, "bad_request", tr`path requis`);
  const p = absoluteOnly(rawPath);
  const mediaType = mediaTypeOf(p);
  if (!mediaType) throw new ApiError(415, "unsupported_media", tr`Seules les images sont servies (png, jpg, gif, webp, heic, svg)`);
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    throw new ApiError(404, "not_found", tr`Fichier introuvable`);
  }
  if (!st.isFile()) throw new ApiError(404, "not_found", tr`Fichier introuvable`);
  if (st.size > MAX_FILE_BYTES) throw new ApiError(413, "payload_too_large", tr`Image > 50 Mo`);
  const maxWidth = rawMaxWidth === undefined || rawMaxWidth === "" ? 0 : Number(rawMaxWidth);
  if (maxWidth && (!Number.isFinite(maxWidth) || maxWidth < 160 || maxWidth > 4096)) {
    throw new ApiError(400, "bad_request", tr`maxWidth : 160 à 4096`);
  }
  // HEIC : Safari l'affiche, Chrome (PC) non → toujours converti en JPEG.
  const convert = (maxWidth || mediaType === "image/heic") && mediaType !== "image/svg+xml" && mediaType !== "image/gif";
  if (!convert) return { data: fs.readFileSync(p), mediaType };
  const w = Math.round(maxWidth || 4096);
  const key = createHash("sha1").update(`${p}|${st.mtimeMs}|${st.size}|${w}`).digest("hex").slice(0, 24);
  const out = path.join(THUMB_DIR, `${key}.jpg`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(THUMB_DIR, { recursive: true, mode: 0o700 });
    try {
      if (!(await toJpeg(p, out, w))) return { data: fs.readFileSync(p), mediaType }; // pas d'outil : image d'origine
    } catch (e) {
      throw new ApiError(500, "internal", tr`Conversion impossible : ${(e as Error).message.slice(0, 200)}`);
    }
  }
  return { data: fs.readFileSync(out), mediaType: "image/jpeg" };
}

/* ---------- v0.12 : vidéos (GET /api/files) ---------- */

export type VideoFile = { path: string; size: number; mediaType: string };

/** Vidéo demandée à /api/files : undefined si ce n'est pas une vidéo (→ image). */
export function videoFile(rawPath: unknown): VideoFile | undefined {
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  const mediaType = videoTypeOf(rawPath.trim());
  if (!mediaType) return undefined;
  const p = absoluteOnly(rawPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    throw new ApiError(404, "not_found", tr`Fichier introuvable`);
  }
  if (!st.isFile()) throw new ApiError(404, "not_found", tr`Fichier introuvable`);
  if (st.size > MAX_VIDEO_BYTES) throw new ApiError(413, "payload_too_large", tr`Vidéo > 4 Go`);
  return { path: p, size: st.size, mediaType };
}

/** Vignette d'une vidéo : une image vers 1 s (ou la première si la vidéo est plus courte), en JPEG. */
export async function videoPoster(v: VideoFile, rawMaxWidth: unknown): Promise<Buffer> {
  const maxWidth = Number(rawMaxWidth);
  if (!Number.isFinite(maxWidth) || maxWidth < 160 || maxWidth > 4096) throw new ApiError(400, "bad_request", tr`maxWidth : 160 à 4096`);
  const st = fs.statSync(v.path);
  const w = Math.round(maxWidth);
  const key = createHash("sha1").update(`${v.path}|${st.mtimeMs}|${st.size}|${w}|poster`).digest("hex").slice(0, 24);
  const out = path.join(THUMB_DIR, `${key}.jpg`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(THUMB_DIR, { recursive: true, mode: 0o700 });
    const scale = `scale='min(${w},iw)':-2`;
    const grab = (ss: string) =>
      run(env.ffmpegBin, ["-hide_banner", "-loglevel", "error", "-y", "-ss", ss, "-i", v.path, "-frames:v", "1", "-vf", scale, "-q:v", "4", out], { timeout: 30000, windowsHide: true });
    try {
      await grab("1");
      if (!fs.existsSync(out)) await grab("0");
    } catch (e) {
      throw new ApiError(500, "internal", tr`Vignette impossible : ${(e as Error).message.slice(0, 200)}`);
    }
    if (!fs.existsSync(out)) throw new ApiError(500, "internal", tr`Vignette impossible`);
  }
  return fs.readFileSync(out);
}
