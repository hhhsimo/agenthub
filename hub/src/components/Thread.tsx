import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { contractAtLeast, type Message, type PendingRequest } from "../api/types";
import { useHub, type Stream } from "../store";
import { buildItems, groupTools, imagesOf, type FileChange } from "../lib/thread";
import { MessageImages } from "./MessageImages";
import { duration, usd } from "../lib/format";
import { ToolGroup, ToolRow } from "./ToolRow";
import { RequestCard } from "./RequestCard";
import { Icon } from "./Icon";
import { tr } from "../lib/i18n";

const Md = memo(function Md({ text }: { text: string }) {
  return (
    <div className="md">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{ a: ({ node: _n, ...p }) => <a {...p} target="_blank" rel="noreferrer" /> }}
      >
        {text}
      </Markdown>
    </div>
  );
});

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking">
      <button type="button" className="thinking-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="think" size={16} />
        {tr`Réflexion`}
        <Icon name="chevron" size={14} className={open ? "rot180" : ""} />
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function Files({ files }: { files: FileChange[] }) {
  return (
    <div className="files">
      <div className="files-head">
        {tr`${files.length} fichier${files.length > 1 ? "s" : ""} modifié${files.length > 1 ? "s" : ""}`}
      </div>
      {files.map((f) => (
        <div key={f.path} className="files-row">
          <span className="files-path">{f.path}</span>
          {f.created && <span className="files-new">{tr`nouveau`}</span>}
          <span className="files-add">+{f.add}</span>
          {!f.created && <span className="files-del">−{f.del}</span>}
        </div>
      ))}
    </div>
  );
}

function resultLabel(m: Message): string {
  const r = m.result!;
  const what =
    r.subtype === "success"
      ? tr`Tour terminé`
      : r.subtype === "interrupted"
        ? tr`Interrompu`
        : r.subtype === "error_max_turns"
          ? tr`Arrêté : trop d'étapes`
          : tr`Le tour a échoué`;
  // coût 0 (modèle local Hermes, terminal) : pas de « 0,00 $ »
  return r.costUsd > 0 ? `${what} · ${duration(r.durationMs)} · ${usd(r.costUsd)}` : `${what} · ${duration(r.durationMs)}`;
}

type Props = {
  messages: Message[];
  streams: Stream[];
  pending: PendingRequest[];
  loading: boolean;
  error?: string | null;
  status: string;
};

export function Thread({ messages, streams, pending, loading, error, status }: Props) {
  const items = useMemo(() => buildItems(messages), [messages]);
  // v0.9 : le Mac sert les images (GET /api/files) → vignettes ; avant : simple mention « 1 image jointe »
  const canShow = useHub((s) => contractAtLeast(s.server?.contractVersion, 9));
  const blocks = useMemo(() => groupTools(items), [items]);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (atBottom.current) setShowJump(false);
  };

  const jump = (smooth = true) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    atBottom.current = true;
    setShowJump(false);
  };

  // Ouverture : en bas directement
  useEffect(() => {
    jump(false);
  }, []);

  // La zone visible rétrécit (clavier iPhone, barre de saisie qui grandit) : rester collé en bas si on y était
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Contenu nouveau : on suit si on était en bas, sinon on propose d'y aller
  const streamLen = streams.reduce((n, s) => n + s.text.length, 0);
  useLayoutEffect(() => {
    if (atBottom.current) jump(false);
    else setShowJump(true);
  }, [items.length, streamLen, pending.length]);

  return (
    <div className="thread-wrap">
      <div className="thread" ref={scroller} onScroll={onScroll}>
        <div className="thread-inner">
          {loading && messages.length === 0 && <p className="empty">{tr`Chargement de la conversation…`}</p>}
          {blocks.map((it) => {
            switch (it.t) {
              case "tools":
                return (
                  <Fragment key={it.key}>
                    <ToolGroup tools={it.tools} />
                    {canShow && <MessageImages images={imagesOf(...it.tools.flatMap((x) => [x.use, x.result]))} />}
                  </Fragment>
                );
              case "user":
                if (it.m.text?.trimStart().startsWith("<task-notification>")) return <TaskNote key={it.key} text={it.m.text} />;
                return (
                  <div key={it.key} className="msg-user">
                    <div className="bubble">
                      <UserText text={it.m.text ?? ""} />
                      {!!it.m.images?.length && !canShow && (
                        <span className="bubble-att">
                          {tr`${it.m.images.length} image${it.m.images.length > 1 ? "s" : ""} jointe${it.m.images.length > 1 ? "s" : ""}`}
                        </span>
                      )}
                    </div>
                    {canShow && <MessageImages images={imagesOf(it.m)} />}
                  </div>
                );
              case "text":
                return (
                  <Fragment key={it.key}>
                    {it.m.text && <Md text={it.m.text} />}
                    {canShow && <MessageImages images={imagesOf(it.m)} />}
                  </Fragment>
                );
              case "thinking":
                return <Thinking key={it.key} text={it.m.text ?? ""} />;
              case "tool":
                return (
                  <Fragment key={it.key}>
                    <ToolRow use={it.use} result={it.result} children={it.children} />
                    {canShow && <MessageImages images={imagesOf(it.use, it.result)} />}
                  </Fragment>
                );
              case "result":
                return (
                  <div key={it.key} className="turn-end">
                    {it.files.length > 0 && <Files files={it.files} />}
                    <div className="note">
                      <span className="note-line" />
                      <span>{resultLabel(it.m)}</span>
                      <span className="note-line" />
                    </div>
                  </div>
                );
              case "system":
                return (
                  <div key={it.key} className="note">
                    <span className="note-line" />
                    <span>{it.m.text}</span>
                    <span className="note-line" />
                  </div>
                );
            }
          })}
          {streams.map((s) =>
            s.kind === "text" ? (
              <div key={s.streamId} className="streaming">
                <Md text={s.text} />
              </div>
            ) : (
              <div key={s.streamId} className="thinking thinking-live">
                <span className="thinking-head">
                  <Icon name="think" size={16} />
                  {tr`Réfléchit…`}
                </span>
              </div>
            ),
          )}
          {status === "error" && error && (
            <div className="error-box">
              <Icon name="error" size={18} />
              <span>{error}</span>
            </div>
          )}
          {pending.map((r) => (
            <RequestCard key={r.requestId} r={r} />
          ))}
        </div>
      </div>
      {showJump && (
        <button type="button" className="jump" onClick={() => jump()}>
          <Icon name="down" size={18} />
          {tr`Nouveaux messages`}
        </button>
      )}
    </div>
  );
}

/** Fin d'une tâche de fond de Claude Code (message <task-notification> injecté dans la conversation) : une ligne discrète. */
function TaskNote({ text }: { text: string }) {
  const tag = (n: string) => text.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`))?.[1]?.trim() ?? "";
  const status = tag("status");
  const summary = tag("summary");
  const what = summary.match(/"([^"]+)"/)?.[1] ?? summary;
  const code = summary.match(/exit code (\d+)/)?.[1];
  const label = status === "completed" ? tr`terminée` : status === "failed" ? tr`en échec` : status === "killed" ? tr`arrêtée` : status || tr`mise à jour`;
  return (
    <div className={`task-note${status === "failed" || (code && code !== "0") ? " bad" : ""}`}>
      <span className="task-note-dot" aria-hidden="true" />
      <span>
        {tr`Tâche de fond ${label}${what ? ` : ${what}` : ""}${code && code !== "0" ? ` (code ${code})` : ""}`}
      </span>
    </div>
  );
}

const PASTE_RE = /<pasted_content id="([^"]+)">([\s\S]*?)<\/pasted_content id="\1">/g;

/**
 * Texte d'un message de l'utilisateur. Un long texte collé dans le terminal (<pasted_content>) devient une pastille
 * « Texte collé · N lignes » à déplier, et un long message est replié (« Afficher tout ») : le fil reste lisible.
 */
function UserText({ text }: { text: string }) {
  const [full, setFull] = useState(false);
  const parts: ({ t: "text"; v: string } | { t: "paste"; id: string; v: string })[] = [];
  let i = 0;
  for (const m of text.matchAll(PASTE_RE)) {
    if (m.index! > i) parts.push({ t: "text", v: text.slice(i, m.index) });
    parts.push({ t: "paste", id: m[1], v: m[2].trim() });
    i = m.index! + m[0].length;
  }
  if (i < text.length) parts.push({ t: "text", v: text.slice(i) });
  // pas de ligne vide autour d'un texte collé
  for (let k = parts.length - 1; k >= 0; k--) {
    const p = parts[k];
    if (p.t === "text" && parts.some((x) => x.t === "paste")) {
      p.v = p.v.trim();
      if (!p.v) parts.splice(k, 1);
    }
  }
  const plain = parts.filter((p) => p.t === "text").map((p) => p.v).join("").trim();
  const long = plain.length > 700 || plain.split("\n").length > 14;
  return (
    <>
      {parts.map((p, k) =>
        p.t === "paste" ? (
          <Pasted key={k} text={p.v} />
        ) : (
          <span key={k} className={long && !full ? "bubble-clamp" : undefined}>
            {k === 0 ? p.v.replace(/^\s+/, "") : p.v}
          </span>
        ),
      )}
      {long && (
        <button type="button" className="bubble-more" onClick={() => setFull((f) => !f)}>
          {full ? tr`Réduire` : tr`Afficher tout`}
        </button>
      )}
    </>
  );
}

function Pasted({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const lines = text.split("\n").length;
  const first = text.split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() ?? "";
  return (
    <span className="pasted">
      <button type="button" className="pasted-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="pasted-title">{first || tr`Texte collé`}</span>
        <span className="pasted-meta">
          {tr`Texte collé · ${lines} ligne${lines > 1 ? "s" : ""}`}
        </span>
      </button>
      {open && <span className="pasted-body">{text}</span>}
    </span>
  );
}
