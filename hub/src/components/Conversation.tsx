import { useEffect, useRef, useState } from "react";
import { edgeSwipeBack } from "../lib/swipe";
import { useFixedHead } from "../lib/fixedHead";
import { contractAtLeast } from "../api/types";
import { TerminalView } from "./TerminalView";
import { useHub } from "../store";
import { ensureLoaded, fetchSession, interrupt } from "../hub";
import { SessionMenu } from "./SessionMenu";
import { defaultMode, EFFORT_LABEL, modeLabel, shortModel, cliLabel, isCli } from "../lib/modes";
import { displayTitle } from "../lib/sessions";
import { activityOf } from "../lib/activity";
import { usd } from "../lib/format";
import { navigate } from "../router";
import { Thread } from "./Thread";
import { Composer } from "./Composer";
import { Icon } from "./Icon";
import { AttentionBanner } from "./AttentionBanner";
import { hostName } from "../lib/host";
import { locale, tr } from "../lib/i18n";

const EMPTY: never[] = [];

export function Conversation({ id }: { id: string }) {
  const session = useHub((s) => s.sessions[id]);
  const messages = useHub((s) => s.messages[id] ?? EMPTY);
  const streams = useHub((s) => s.streams[id] ?? EMPTY);
  const loaded = useHub((s) => !!s.loaded[id]);
  const last = useHub((s) => s.lastTool[id]);
  const project = useHub((s) => s.projects.find((p) => p.id === session?.projectId));
  const conn = useHub((s) => s.conn);
  const contract = useHub((s) => s.server?.contractVersion);
  const claudeMode = defaultMode(contract);
  const hermesEngine = useHub((s) => s.engines?.find((e) => e.id === "hermes"));
  // v0.7 : sessions tmux → bascule « Fil » (messages) / « Terminal » (écran réel + touches), mémorisée par session
  const [termView, setTermView] = useState<Record<string, boolean>>({});

  const listReady = useHub((s) => s.projects.length > 0);
  useEffect(() => {
    if (session) ensureLoaded(id);
    // session absente de la liste (ancienne, masquée par défaut) : la demander directement
    else if (conn === "connected" && listReady) void fetchSession(id);
  }, [id, !!session, conn, listReady]);

  // téléphone : glisser depuis le bord gauche = retour à la liste
  const sectionRef = useRef<HTMLElement>(null);
  const headRef = useFixedHead<HTMLElement>(`${id}:${!!session}`);
  useEffect(() => {
    const el = sectionRef.current;
    return el ? edgeSwipeBack(el, () => navigate("/")) : undefined;
  }, [!!session]);

  if (!session) {
    return (
      <section className="conversation">
        <AttentionBanner currentId={id} />
        <div className="placeholder">{conn === "connected" ? tr`Cette session n'existe plus sur le ${hostName()}.` : tr`Connexion au ${hostName()}…`}</div>
      </section>
    );
  }

  const a = activityOf(session, last);
  const projectName = project?.name ?? session.projectId;
  const canInterrupt = session.source !== "terminal" && (session.status === "running" || session.status === "waiting_permission");
  const canTerm = session.source === "tmux" && session.status !== "done" && contractAtLeast(contract, 7);
  const showTerm = canTerm && !!termView[id];
  const hermes = session.engine === "hermes";
  const normalMode = hermes ? (hermesEngine?.defaultPermissionMode ?? "bypassPermissions") : claudeMode;
  const ctx = session.context && session.context.sizeTokens > 0 ? Math.round((100 * session.context.usedTokens) / session.context.sizeTokens) : null;

  return (
    <section className="conversation has-fixed-head" ref={sectionRef}>
      <header className="conv-head fixed-head" ref={headRef}>
        <button type="button" className="icon-btn back-btn" aria-label={tr`Retour à la liste`} onClick={() => navigate("/")}>
          <Icon name="back" />
        </button>
        <div className="conv-title-block">
          <h2 className="conv-title">{displayTitle(session, project?.name)}</h2>
          <div className="conv-meta">
            {/* téléphone : une seule ligne « activité · projet » ; le reste est dans le menu « … » */}
            <span className={`conv-activity tone-${a.tone}`}>
              {a.busy ? <span className="spinner spinner-sm" /> : <Icon name={a.icon} size={16} />}
              <span className="conv-activity-text">{a.label}</span>
            </span>
            <span className="sep" />
            <span className="conv-project">
              {projectName}
              <span className="meta-extra">
                {project?.gitBranch ? ` · ${project.gitBranch}` : ""}
                {session.source === "tmux" ? ` · terminal ${session.tmux?.target ?? ""}` : ""}
                {session.source === "terminal" ? tr` · Terminal du ${hostName()} · lecture seule` : ""}
              </span>
            </span>
            <span className="meta-extra">
            {hermes && (
              <>
                <span className="sep" />
                <span className="engine-tag" title={session.model ?? undefined}>
                  Hermes · {shortModel(session.model)}
                </span>
              </>
            )}
            {isCli(session.engine) && (
              <>
                <span className="sep" />
                <span className="engine-tag" title={session.model ?? undefined}>
                  {cliLabel(session.engine, session.model)}
                </span>
              </>
            )}
            {!hermes && session.effort && (
              <>
                <span className="sep" />
                <span>effort {EFFORT_LABEL[session.effort].toLowerCase()}</span>
              </>
            )}
            {session.source === "sdk" && session.permissionMode !== normalMode && (
              <>
                <span className="sep" />
                <span>{modeLabel(session.permissionMode, session.engine)}</span>
              </>
            )}
            {ctx !== null && (
              <>
                <span className="sep" />
                <span className={ctx >= 85 ? "tone-warn" : undefined} title={`${session.context!.usedTokens.toLocaleString(locale)} / ${session.context!.sizeTokens.toLocaleString(locale)} tokens`}>
                  {tr`contexte ${ctx} %`}
                </span>
              </>
            )}
            {session.stats.turns > 0 && (
              <>
                <span className="sep" />
                <span>
                  {tr`${session.stats.turns} tour${session.stats.turns > 1 ? "s" : ""}${hermes ? " · local" : isCli(session.engine) ? "" : ` · ${usd(session.stats.costUsd)}`}`}
                </span>
              </>
            )}
            </span>
          </div>
        </div>
        {canTerm && (
          <div className="view-switch" role="tablist" aria-label={tr`Affichage`}>
            <button type="button" role="tab" aria-selected={!showTerm} className={!showTerm ? "on" : ""} onClick={() => setTermView((v) => ({ ...v, [id]: false }))}>
              {tr`Fil`}
            </button>
            <button type="button" role="tab" aria-selected={showTerm} className={showTerm ? "on" : ""} onClick={() => setTermView((v) => ({ ...v, [id]: true }))}>
              Terminal
            </button>
          </div>
        )}
        {canInterrupt && (
          <button type="button" className="btn btn-outline head-interrupt" onClick={() => interrupt(session.id)}>
            <Icon name="stop" size={16} />
            <span className="btn-label">{tr`Interrompre`}</span>
          </button>
        )}
        <SessionMenu session={session} />
      </header>

      <AttentionBanner currentId={id} />

      {showTerm ? (
        <TerminalView key={`term-${id}`} sessionId={id} />
      ) : (
        <Thread
          key={`thread-${id}`}
          messages={messages}
          streams={streams}
          pending={session.pendingRequests}
          loading={!loaded}
          error={session.error}
          status={session.status}
        />
      )}
      <Composer key={`composer-${id}`} session={session} projectName={projectName} />
    </section>
  );
}
