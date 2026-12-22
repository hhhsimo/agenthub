import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HUB_HOME } from "./platform.js";
import { ApiError } from "./types.js";
import { tr } from "./i18n.js";

/** §3.5 v0.7 — images jointes à un prompt : validées puis enregistrées dans ~/.agent-hub/uploads/. */

export const UPLOAD_DIR = path.join(HUB_HOME, "uploads");
const TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const MAX_IMAGES = 5;
const MAX_BYTES = 5 * 1024 * 1024;

export type SavedImage = { mediaType: string; path: string; data: string };

export function saveImages(input: unknown): SavedImage[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ApiError(400, "bad_request", tr`images doit être une liste`);
  if (input.length > MAX_IMAGES) throw new ApiError(400, "bad_request", tr`${MAX_IMAGES} images maximum`);
  const out: SavedImage[] = [];
  for (const img of input) {
    const mediaType = (img as { mediaType?: unknown })?.mediaType;
    let data = (img as { data?: unknown })?.data;
    if (typeof mediaType !== "string" || !TYPES[mediaType]) {
      throw new ApiError(415, "unsupported_media", tr`Image : seuls image/png, image/jpeg et image/webp sont acceptés`);
    }
    if (typeof data !== "string" || !data) throw new ApiError(400, "bad_request", "Image : data (base64) manquant");
    data = data.replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(data as string, "base64");
    if (!buf.length) throw new ApiError(400, "bad_request", "Image : base64 invalide");
    if (buf.length > MAX_BYTES) throw new ApiError(413, "payload_too_large", tr`Image trop lourde (5 Mo max)`);
    fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
    const file = path.join(UPLOAD_DIR, `${randomUUID()}.${TYPES[mediaType]}`);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    out.push({ mediaType, path: file, data: buf.toString("base64") });
  }
  return out;
}

/** Suffixe ajouté au texte collé dans un terminal (Claude lit les fichiers). */
export function imagesMarker(images: { path: string }[]): string {
  return images.length ? `[Images jointes : ${images.map((i) => i.path).join(" | ")}]` : "";
}

/** Retrouve les images d'un texte de transcript qui contient le marqueur ; renvoie aussi le texte sans marqueur. */
export function parseImagesMarker(text: string): { text: string; images?: { mediaType: string; path: string }[] } {
  const m = text.match(/\s*\[Images jointes : ([^\]]+)\]\s*$/);
  if (!m) return { text };
  const images = m[1]
    .split(m[1].includes(" | ") ? " | " : /\s+(?=[/~]|[A-Za-z]:[\\/])/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const ext = path.extname(p).slice(1).toLowerCase();
      return { mediaType: ext === "jpg" ? "image/jpeg" : `image/${ext}`, path: p };
    });
  return { text: text.slice(0, m.index).trim(), images };
}
