import type { ImageAttachment } from "../api/types";
import { tr } from "./i18n";

export const MAX_IMAGES = 5;
const MAX_SIDE = 2000; // px : suffisant pour que Claude lise une capture, et léger à envoyer
const MAX_BYTES = 4.5 * 1024 * 1024; // le Mac refuse au-delà de 5 Mo (413)

export type Pending = { att: ImageAttachment; url: string; name: string };

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]+,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(b);
  });
}

/** Photo ou capture → pièce jointe. Réduite (≤ 2000 px, ≤ 4,5 Mo) si besoin ; PNG gardé pour les captures légères. */
export async function toAttachment(file: Blob, name = "image"): Promise<Pending> {
  const url = URL.createObjectURL(file);
  const okType = file.type === "image/png" || file.type === "image/jpeg" || file.type === "image/webp";
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error(tr`Image illisible`));
    i.src = url;
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  if (okType && scale === 1 && file.size <= MAX_BYTES) {
    return { att: { mediaType: file.type as ImageAttachment["mediaType"], data: await blobToBase64(file) }, url, name };
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
  let q = 0.88;
  let blob: Blob | null = null;
  for (;;) {
    blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", q));
    if (!blob || blob.size <= MAX_BYTES || q < 0.5) break;
    q -= 0.12;
  }
  if (!blob) throw new Error(tr`Conversion impossible`);
  return { att: { mediaType: "image/jpeg", data: await blobToBase64(blob) }, url, name };
}
