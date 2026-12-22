// v0.9 : images produites, citées ou jointes dans le fil — vignettes, puis visionneuse plein écran.
// v0.12 : vidéos de l'agent (vignette tirée de la vidéo, lecture dans la visionneuse) ; zoom maison (ZoomPan).
import { useEffect, useState } from "react";
import { fileApi } from "../api/client";
import { isVideo, type Media } from "../api/types";
import { store, toast, useHub } from "../store";
import { Icon } from "./Icon";
import { ZoomPan } from "./ZoomPan";
import { hostName } from "../lib/host";
import { tr } from "../lib/i18n";

type MessageImage = Media;

/** Adresse directe d'une vidéo du Mac (une balise <video> ne peut pas envoyer le header Authorization). */
function videoUrl(v: Media): string {
  const { baseUrl, token } = store.get().settings;
  return `${baseUrl}/api/files?path=${encodeURIComponent(v.path ?? "")}&token=${encodeURIComponent(token)}`;
}
const sizeLabel = (b?: number) => (!b ? "" : b >= 1024 ** 3 ? tr`${(b / 1024 ** 3).toFixed(1)} Go` : tr`${Math.max(1, Math.round(b / 1024 ** 2))} Mo`);

/** Cache des images du Mac (URL blob) : le token reste dans le header, jamais dans une URL d'<img>. */
const cache = new Map<string, Promise<string>>();
export const imageKey = (img: MessageImage) => img.url || img.path || "";
const nameOf = (img: MessageImage) => img.name || (img.path || img.url || "").split(/[/\\]/).pop()?.split("?")[0] || "image";

function loadImage(img: MessageImage, maxWidth?: number): Promise<string> {
  if (img.url) return Promise.resolve(img.url);
  if (isVideo(img) && !maxWidth) return Promise.resolve(videoUrl(img));
  if (!img.path) return Promise.reject(new Error(tr`image sans chemin`));
  const k = `${img.path}|${maxWidth ?? 0}`;
  let p = cache.get(k);
  if (!p) {
    const { baseUrl, token } = store.get().settings;
    p = fileApi.image({ baseUrl, token }, img.path, maxWidth).then((b) => URL.createObjectURL(b));
    p.catch(() => cache.delete(k)); // réessai possible plus tard
    cache.set(k, p);
  }
  return p;
}

function useImage(img: MessageImage, maxWidth?: number) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setFailed(false);
    loadImage(img, maxWidth).then(
      (s) => alive && setSrc(s),
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [img.path, img.url, maxWidth]);
  return { src, failed };
}

const THUMB_W = Math.min(1200, Math.round(320 * (window.devicePixelRatio || 1)));

function Thumb({ img, onOpen }: { img: MessageImage; onOpen: () => void }) {
  const { src, failed } = useImage(img, THUMB_W);
  const [broken, setBroken] = useState(false);
  const video = isVideo(img);
  // fichier supprimé depuis (ou illisible) : pas de tuile vide
  if (failed || broken) return null;
  return (
    <button type="button" className={`img-thumb${video ? " is-video" : ""}`} onClick={onOpen} title={nameOf(img)} aria-label={`${video ? tr`Lire la vidéo` : tr`Voir l'image`} ${nameOf(img)}`}>
      {src ? <img src={src} alt={nameOf(img)} onError={() => setBroken(true)} /> : <span className="img-thumb-ph" />}
      {video && (
        <span className="img-play" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22">
            <path d="M8 5.5v13l10.5-6.5z" fill="currentColor" />
          </svg>
        </span>
      )}
      <span className="img-thumb-name">
        {nameOf(img)}
        {video && img.sizeBytes ? ` · ${sizeLabel(img.sizeBytes)}` : ""}
      </span>
    </button>
  );
}

/**
 * Vignettes sous un message. La visionneuse ne fait défiler que les images de CE message (ou de ce groupe d'actions),
 * pas toutes celles de la conversation : on voit ce que Claude présente maintenant.
 */
export function MessageImages({ images }: { images: MessageImage[] }) {
  if (!images.length) return null;
  const open = (img: MessageImage) => store.set({ viewer: { images, index: Math.max(0, images.indexOf(img)) } });
  return (
    <div className="img-row">
      {images.map((img) => (
        <Thumb key={imageKey(img)} img={img} onOpen={() => open(img)} />
      ))}
    </div>
  );
}

/** Au-delà, on n'essaie pas de mettre la vidéo en mémoire pour le partage : ouverte dans Safari (Partager › Enregistrer la vidéo). */
const SHARE_MAX_BYTES = 80 * 1024 ** 2;
const tooBigToShare = (img: MessageImage) => isVideo(img) && (img.sizeBytes ?? 0) > SHARE_MAX_BYTES;
const canShareFiles = () => typeof navigator.canShare === "function";

/** Télécharge le fichier (avec progression) pour pouvoir le passer à la feuille de partage. */
async function fetchFile(img: MessageImage, signal: AbortSignal, onProgress: (p: number) => void): Promise<File> {
  const src = await loadImage(img);
  const res = await fetch(src, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get("Content-Length")) || img.sizeBytes || 0;
  let blob: Blob;
  if (res.body && total) {
    const reader = res.body.getReader();
    const parts: BlobPart[] = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onProgress(Math.min(0.99, got / total));
    }
    blob = new Blob(parts, { type: res.headers.get("Content-Type") || img.mediaType || "" });
  } else blob = await res.blob();
  const type = !blob.type || blob.type === "application/octet-stream" ? img.mediaType || blob.type : blob.type;
  return new File([blob], nameOf(img), { type });
}

type Prep = { state: "idle" | "loading" | "ready" | "error"; progress: number; file?: File };

/**
 * Prépare le fichier DÈS l'ouverture dans la visionneuse. Indispensable sur iPhone : Safari n'ouvre la feuille de partage
 * que si navigator.share() est appelé dans le geste même (pas après un téléchargement de plusieurs secondes),
 * sinon NotAllowedError — c'est ce qui faisait marcher le bouton « 1 fois sur 5 » avec les vidéos.
 */
function usePreparedFile(img: MessageImage): [Prep, () => void] {
  const [prep, setPrep] = useState<Prep>({ state: "idle", progress: 0 });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!canShareFiles() || tooBigToShare(img)) return setPrep({ state: "idle", progress: 0 });
    const ac = new AbortController();
    setPrep({ state: "loading", progress: 0 });
    fetchFile(img, ac.signal, (progress) => setPrep((p) => (p.state === "loading" ? { ...p, progress } : p))).then(
      (file) => setPrep({ state: navigator.canShare({ files: [file] }) ? "ready" : "idle", progress: 1, file }),
      () => !ac.signal.aborted && setPrep({ state: "error", progress: 0 }),
    );
    return () => ac.abort(); // image suivante ou visionneuse fermée : on libère
  }, [imageKey(img), attempt]);
  return [prep, () => setAttempt((a) => a + 1)];
}

/** Bouton « Enregistrer » de la visionneuse : partage immédiat du fichier déjà prêt (feuille iOS › Enregistrer la vidéo / l'image). */
function SaveButton({ img }: { img: MessageImage }) {
  const [prep, retry] = usePreparedFile(img);
  const video = isVideo(img);

  const onClick = () => {
    if (prep.state === "ready" && prep.file) {
      // aucun await avant share() : on reste dans le geste de l'utilisateur
      navigator.share({ files: [prep.file] }).catch((e: Error) => {
        if (e.name === "AbortError") return; // feuille fermée sans rien choisir
        if (e.name === "NotAllowedError") toast(tr`Retouche « Enregistrer » : iOS a refusé l'ouverture du partage.`, "error");
        else toast(tr`Enregistrement impossible : ${e.message}`, "error");
      });
      return;
    }
    if (prep.state === "error") return retry();
    if (prep.state === "loading") return;
    // pas de partage de fichiers (PC) ou vidéo trop lourde
    if (tooBigToShare(img)) {
      window.open(videoUrl(img), "_blank", "noopener");
      toast(tr`Vidéo lourde ouverte dans Safari : Partager › Enregistrer la vidéo.`);
      return;
    }
    loadImage(img).then(
      (src) => {
        const a = document.createElement("a");
        a.href = src;
        a.download = nameOf(img);
        a.click();
      },
      (e: Error) => toast(tr`Enregistrement impossible : ${e.message}`, "error"),
    );
  };

  const label =
    prep.state === "loading"
      ? tr`Préparation${prep.progress > 0 ? ` ${Math.round(prep.progress * 100)} %` : "…"}`
      : prep.state === "error"
        ? tr`Réessayer`
        : video
          ? tr`Enregistrer la vidéo`
          : tr`Enregistrer`;
  return (
    <button type="button" className={`btn ${prep.state === "ready" ? "btn-primary" : "btn-ghost"} viewer-save`} onClick={onClick} disabled={prep.state === "loading"}>
      {label}
    </button>
  );
}

/** Visionneuse plein écran : pincer / double-toucher pour zoomer (seule l'image bouge), glisser pour changer, Échap pour fermer. */
export function ImageViewer() {
  const viewer = useHub((s) => s.viewer);
  const close = () => store.set({ viewer: undefined });
  const go = (d: number) =>
    store.set((s) => (s.viewer ? { viewer: { ...s.viewer, index: (s.viewer.index + d + s.viewer.images.length) % s.viewer.images.length } } : {}));
  const [chrome, setChrome] = useState(true);

  useEffect(() => {
    if (!viewer) return;
    setChrome(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key === "ArrowRight") go(1);
      if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [!!viewer]);

  if (!viewer) return null;
  const img = viewer.images[viewer.index];
  const many = viewer.images.length > 1;
  const video = isVideo(img);
  return (
    <div className={`viewer${chrome ? "" : " viewer-bare"}`} role="dialog" aria-modal="true" aria-label={video ? tr`Vidéo` : "Image"}>
      <div className="viewer-bar">
        <button type="button" className="icon-btn" aria-label={tr`Fermer`} onClick={close}>
          <Icon name="close" />
        </button>
        <span className="viewer-name">
          {nameOf(img)}
          {many ? ` · ${viewer.index + 1}/${viewer.images.length}` : ""}
        </span>
        <SaveButton key={imageKey(img)} img={img} />
      </div>
      <div className="viewer-stage">
        {video ? (
          <VideoPlayer key={imageKey(img)} v={img} onSwipe={many ? go : undefined} />
        ) : (
          <ZoomPan resetKey={imageKey(img)} onSwipe={many ? go : undefined} onTap={() => setChrome((c) => !c)}>
            <FullImage key={imageKey(img)} img={img} />
          </ZoomPan>
        )}
        {many && (
          <>
            <button type="button" className="viewer-nav prev" aria-label={tr`Précédente`} onClick={() => go(-1)}>
              <Icon name="back" />
            </button>
            <button type="button" className="viewer-nav next" aria-label={tr`Suivante`} onClick={() => go(1)}>
              <Icon name="back" className="flip" />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function FullImage({ img }: { img: MessageImage }) {
  const { src, failed } = useImage(img);
  if (failed) return <p className="empty">{tr`Image introuvable sur le ${hostName()} (supprimée depuis ?).`}</p>;
  if (!src) return <span className="spinner" />;
  return <img className="viewer-img" src={src} alt={nameOf(img)} draggable={false} />;
}

/** Lecteur vidéo (lecture dans la page, plein écran natif possible). Glisser horizontalement = vidéo suivante. */
function VideoPlayer({ v, onSwipe }: { v: MessageImage; onSwipe?: (d: 1 | -1) => void }) {
  const [error, setError] = useState(false);
  const [x0, setX0] = useState<number | null>(null);
  if (error) return <p className="empty">{tr`Vidéo introuvable ou illisible sur ce téléphone.`}</p>;
  return (
    <div
      className="viewer-video-wrap"
      onTouchStart={(e) => e.touches.length === 1 && setX0(e.touches[0].clientX)}
      onTouchEnd={(e) => {
        if (x0 === null || !onSwipe) return;
        const dx = e.changedTouches[0].clientX - x0;
        setX0(null);
        if (Math.abs(dx) > 80) onSwipe(dx < 0 ? 1 : -1);
      }}
    >
      <video className="viewer-video" src={videoUrl(v)} controls playsInline autoPlay preload="metadata" onError={() => setError(true)} />
    </div>
  );
}
