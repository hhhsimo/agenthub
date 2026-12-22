import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { contractAtLeast, isReadOnly, type Session } from "../api/types";
import { interrupt, resumeSession, sendMessage, showOnMac } from "../hub";
import { navigate } from "../router";
import { defaultMode } from "../lib/modes";
import { toast, useHub } from "../store";
import { MAX_IMAGES, toAttachment, type Pending } from "../lib/images";
import { isPhone, isTouchFirst } from "../lib/viewport";
import { Icon } from "./Icon";
import { VoiceButton } from "./VoiceButton";
import { hostName } from "../lib/host";
import { tr } from "../lib/i18n";

const drafts = new Map<string, string>();

export function Composer({ session, projectName }: { session: Session; projectName: string }) {
  const quick = useHub((s) => s.settings.quickReplies);
  const conn = useHub((s) => s.conn);
  const contract = useHub((s) => s.server?.contractVersion);
  const hasTerminal = useHub((s) => s.server?.features?.terminal !== false); // v0.15 : pas de tmux sous Windows
  const [text, setText] = useState(() => drafts.get(session.id) ?? "");
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // brouillon par session (le parent remonte ce composant avec key = session.id)
  useEffect(() => {
    drafts.set(session.id, text);
  }, [session.id, text]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 240) + "px";
  }, [text]);

  // tmux (CONTRACT §7) : impossible d'écrire tant qu'un dialogue est ouvert dans le terminal ou si claude est arrêté
  const tmuxBlocked =
    session.source === "tmux" && (session.status === "waiting_permission" || session.status === "done")
      ? session.status === "done"
        ? contractAtLeast(contract, 5)
          ? tr`Session terminée : menu « … » → Reprendre dans un terminal.`
          : tr`Session terminée : relance claude dans le terminal pour continuer.`
        : contractAtLeast(contract, 7)
          ? tr`Un dialogue est ouvert dans le terminal : réponds-y avec l'onglet « Terminal » en haut.`
          : tr`Un dialogue est ouvert dans le terminal : réponds d'abord à la demande.`
      : null;
  const offline = conn !== "connected" || !!tmuxBlocked;

  // v0.7 : images jointes (bouton, ou coller une capture avec Ctrl+V)
  const canImages = contractAtLeast(contract, 7);
  const [images, setImages] = useState<Pending[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const addFiles = async (files: Blob[]) => {
    const room = MAX_IMAGES - images.length;
    if (room <= 0) return toast(tr`${MAX_IMAGES} images maximum par message`, "error");
    for (const f of files.slice(0, room)) {
      try {
        const p = await toAttachment(f, (f as File).name || "capture");
        setImages((cur) => (cur.length < MAX_IMAGES ? [...cur, p] : cur));
      } catch (e) {
        toast(tr`Image ignorée : ${(e as Error).message}`, "error");
      }
    }
  };
  const removeImage = (i: number) =>
    setImages((cur) => {
      URL.revokeObjectURL(cur[i].url);
      return cur.filter((_, j) => j !== i);
    });

  const send = async (value: string, withImages = true) => {
    const imgs = withImages ? images : [];
    const v = value.trim() || (imgs.length ? tr`Regarde l'image jointe.` : "");
    if (!v || sending) return;
    setSending(true);
    const ok = await sendMessage(session.id, v, imgs.length ? imgs.map((x) => x.att) : undefined);
    setSending(false);
    if (ok && value === text) setText("");
    if (ok && imgs.length) {
      imgs.forEach((x) => URL.revokeObjectURL(x.url));
      setImages([]);
    }
  };

  // v0.5 : claude ouvert à la main dans Terminal (hors tmux) → lecture seule, on propose de le voir ou de le reprendre ici
  if (isReadOnly(session)) {
    const done = session.status === "done";
    return (
      <footer className="composer">
        <div className="composer-inner composer-readonly">
          <p className="composer-note">
            {done
              ? (hasTerminal ? tr`Session Terminal terminée. Tu peux la reprendre dans un terminal pilotable depuis le hub.` : tr`Session Terminal terminée. Tu peux la reprendre ici.`)
              : tr`Session ouverte à la main dans le Terminal du ${hostName()} : lecture seule ici. Pour la piloter depuis le hub, ferme-la sur le ${hostName()} puis reprends-la.`}
          </p>
          <div className="row-actions">
            {!done && hasTerminal && (
              <button type="button" className="btn btn-outline" disabled={conn !== "connected"} onClick={() => showOnMac(session.id)}>
                {tr`Voir sur le ${hostName()}`}
              </button>
            )}
            {done && contractAtLeast(contract, 5) && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={conn !== "connected" || sending}
                onClick={async () => {
                  setSending(true);
                  const s = await resumeSession(session, defaultMode(contract));
                  setSending(false);
                  if (s) navigate(`/s/${s.id}`, true);
                }}
              >
                {hasTerminal ? tr`Reprendre dans un terminal` : tr`Reprendre dans le hub`}
              </button>
            )}
          </div>
        </div>
      </footer>
    );
  }

  const placeholder = isPhone()
    ? session.status === "done"
      ? tr`Écrire pour reprendre…`
      : tr`Message…`
    : session.status === "done"
      ? tr`Écrire pour reprendre la session ${projectName}…`
      : session.status === "running"
        ? tr`Écrire à Claude (sera lu après l'action en cours)…`
        : tr`Répondre à ${projectName}…`;

  // Bouton d'action unique à droite (comme les apps de messagerie) : Envoyer si texte/image, sinon Stop si l'agent
  // travaille, sinon micro (maintenir pour parler).
  const hasContent = !!text.trim() || images.length > 0;
  const working = session.source !== "terminal" && (session.status === "running" || session.status === "waiting_permission");
  // réponses rapides : seulement quand l'agent attend une réponse et qu'on n'est pas en train d'écrire
  const showQuick = quick.length > 0 && !hasContent && session.pendingRequests.length === 0 && (session.status === "waiting_input" || session.status === "done" || session.status === "error");

  return (
    <footer className="composer">
      <div className="composer-inner">
        {tmuxBlocked && <p className="composer-note">{tmuxBlocked}</p>}
        {showQuick && (
          <div className="quick">
            {quick.map((q) => (
              <button key={q} type="button" className="chip" disabled={sending || offline} onClick={() => send(q, false)}>
                {q}
              </button>
            ))}
          </div>
        )}
        {images.length > 0 && (
          <div className="attach-row" aria-label={tr`Images jointes`}>
            {images.map((im, i) => (
              <div key={im.url} className="attach">
                <img src={im.url} alt={im.name} />
                <button type="button" className="attach-x" aria-label={tr`Retirer ${im.name}`} onClick={() => removeImage(i)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <form
          className="composer-row"
          onSubmit={(e) => {
            e.preventDefault();
            void send(text);
          }}
        >
          <div className={`composer-box${offline ? " is-off" : ""}`}>
          {canImages && (
            <>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/*"
                multiple
                hidden
                onChange={(e) => {
                  void addFiles([...(e.target.files ?? [])]);
                  e.target.value = "";
                }}
              />
              <button type="button" className="composer-tool" aria-label={tr`Joindre une image`} title={tr`Joindre une image (ou coller une capture)`} disabled={offline || images.length >= MAX_IMAGES} onClick={() => fileRef.current?.click()}>
                <Icon name="image" size={22} />
              </button>
            </>
          )}
          <label htmlFor="composer" className="sr-only">
            {tr`Message à l'agent`}
          </label>
          <textarea
            id="composer"
            ref={ref}
            rows={1}
            value={text}
            placeholder={placeholder}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              if (!canImages) return;
              const files = [...e.clipboardData.items].filter((it) => it.kind === "file" && it.type.startsWith("image/")).map((it) => it.getAsFile()).filter((f): f is File => !!f);
              if (files.length) {
                e.preventDefault();
                void addFiles(files);
              }
            }}
            onKeyDown={(e) => {
              // téléphone : Entrée = retour à la ligne, on envoie avec le bouton (le PC tactile garde Entrée = envoyer)
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !(isPhone() && isTouchFirst())) {
                e.preventDefault();
                void send(text);
              }
            }}
          />
          </div>
          {hasContent ? (
            <button type="submit" className="composer-action send" aria-label={tr`Envoyer`} disabled={sending || offline}>
              <Icon name="send" size={22} />
            </button>
          ) : working ? (
            <button type="button" className="composer-action stop" aria-label={tr`Interrompre l'agent`} title={tr`Interrompre`} disabled={conn !== "connected"} onClick={() => interrupt(session.id)}>
              <Icon name="stop" size={18} />
            </button>
          ) : (
            <VoiceButton variant="icon" target={session.id} />
          )}
        </form>
      </div>
    </footer>
  );
}
