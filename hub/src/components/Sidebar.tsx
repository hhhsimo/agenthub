import { CLI_NAME, isCli } from "../lib/modes";
import { useEffect, useMemo, useState } from "react";
import { useHub } from "../store";
import { activityOf, ATTENTION_ORDER, needsYou } from "../lib/activity";
import { ago } from "../lib/format";
import { AgentAvatar } from "./AgentAvatar";
import { Icon } from "./Icon";
import { ConnBadge } from "./ConnBadge";
import { backToChat, navigate, useRoute } from "../router";
import { openMac, toggleFullscreen } from "../lib/system";
import { VoiceButton } from "./VoiceButton";
import { UsageStrip } from "./Usage";
import { PhoneTabs } from "./PhoneTabs";
import { useFixedHead } from "../lib/fixedHead";
import { closeSession, loadOldSessions } from "../hub";
import { contractAtLeast } from "../api/types";
import { canCloseSession, displayTitle, isResting } from "../lib/sessions";
import { hostName, hostTitle } from "../lib/host";
import { tr } from "../lib/i18n";

function useNow(ms = 15000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

export function Sidebar({ selectedId }: { selectedId?: string }) {
  const route = useRoute();
  const tab = route.name === "new" ? "projects" : route.name === "mac" ? "mac" : route.name === "settings" ? "settings" : "agents";
  const sessions = useHub((s) => s.sessions);
  const lastTool = useHub((s) => s.lastTool);
  const projects = useHub((s) => s.projects);
  const showOld = useHub((s) => s.showOld);
  const server = useHub((s) => s.server);
  const [showDone, setShowDone] = useState(false);
  const [showResting, setShowResting] = useState(false);
  const [closing, setClosing] = useState(false);
  const now = useNow();
  const headRef = useFixedHead<HTMLDivElement>();

  const list = useMemo(() => {
    const all = Object.values(sessions);
    // ceux qui ont besoin de toi d'abord, puis le plus récent
    return all.sort((a, b) => {
      const na = needsYou(a) ? 0 : 1;
      const nb = needsYou(b) ? 0 : 1;
      if (na !== nb) return na - nb;
      if (na === 0 && ATTENTION_ORDER[a.status] !== ATTENTION_ORDER[b.status]) return ATTENTION_ORDER[a.status] - ATTENTION_ORDER[b.status];
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [sessions]);

  const open = list.filter((s) => s.status !== "done");
  // en haut : ce qui travaille ou t'attend ; « Au repos » (replié) : rien depuis 12 h (la session ouverte reste en haut)
  const resting = open.filter((s) => isResting(s, now) && s.id !== selectedId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const active = open.filter((s) => !resting.includes(s));
  const done = list.filter((s) => s.status === "done");
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const closableResting = resting.filter((s) => canCloseSession(s, server?.contractVersion));

  const closeResting = async () => {
    const n = closableResting.length;
    const others = resting.length - n;
    const msg =
      tr`Fermer ${n} session${n > 1 ? "s" : ""} au repos ? L'historique reste consultable et elles pourront être reprises.` +
      (others ? tr`\n(${others} session${others > 1 ? "s" : ""} ouverte${others > 1 ? "s" : ""} à la main dans le Terminal du ${hostName()} ne peu${others > 1 ? "vent" : "t"} pas être fermée${others > 1 ? "s" : ""} d'ici.)` : "");
    if (!confirm(msg)) return;
    setClosing(true);
    await Promise.all(closableResting.map((s) => closeSession(s.id)));
    setClosing(false);
  };

  const row = (s: (typeof list)[number]) => {
    const a = activityOf(s, lastTool[s.id]);
    return (
      <li key={s.id}>
        <button
          type="button"
          className={`agent-row${s.id === selectedId ? " selected" : ""}`}
          onClick={() => navigate(`/s/${s.id}`)}
          aria-current={s.id === selectedId ? "true" : undefined}
        >
          <AgentAvatar a={a} />
          <span className="agent-row-body">
            <span className="agent-row-top">
              <span className="agent-row-title">{displayTitle(s, projectName(s.projectId))}</span>
              <span className="agent-row-time">{ago(s.updatedAt, now)}</span>
            </span>
            {/* ligne 2 : ce qu'il fait (couleur = attend quelque chose de toi) · projet */}
            <span className="agent-row-line">
              <span className={`agent-row-activity tone-${a.tone}`}>{a.label}</span>
              <span className="agent-row-project">
                {projectName(s.projectId)}
                {s.source === "tmux" ? " · terminal" : s.source === "terminal" ? " · Terminal" : ""}
                {s.engine === "hermes" ? " · Hermes" : isCli(s.engine) ? ` · ${CLI_NAME[s.engine]}` : ""}
              </span>
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <aside className="sidebar has-fixed-head">
      <div className="sidebar-head fixed-head" ref={headRef}>
        <h1 className="sidebar-title">Agents</h1>
        <button type="button" className="icon-btn" aria-label={tr`Ouvrir le ${hostName()}`} title={tr`Ouvrir le ${hostName()}`} onClick={openMac}>
          <Icon name="monitor" />
        </button>
        <button type="button" className="btn btn-primary" onClick={() => navigate("/new")}>
          <Icon name="plus" size={18} />
          {tr`Nouvel agent`}
        </button>
      </div>
      <ConnBadge count={active.length} />
      <UsageStrip />

      <div className="agent-list-scroll">
        {list.length === 0 && <p className="empty">{tr`Aucun agent pour l'instant. Lance-en un avec « Nouvel agent ».`}</p>}
        <ul className="agent-list">{active.map(row)}</ul>
        {list.length > 0 && active.length === 0 && <p className="empty">{tr`Rien en cours.`}</p>}
        {resting.length > 0 && (
          <>
            <div className="done-row">
              <button type="button" className="done-toggle" onClick={() => setShowResting((v) => !v)} aria-expanded={showResting}>
                <Icon name="chevron" size={18} className={showResting ? "rot180" : ""} />
                {tr`Au repos (${resting.length})`}
              </button>
              {showResting && closableResting.length > 0 && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={closing} onClick={closeResting}>
                  {closing ? tr`Fermeture…` : tr`Fermer ${closableResting.length === resting.length ? tr`tout` : closableResting.length}`}
                </button>
              )}
            </div>
            {showResting && <ul className="agent-list">{resting.map(row)}</ul>}
          </>
        )}
        {done.length > 0 && (
          <>
            <button type="button" className="done-toggle" onClick={() => setShowDone((v) => !v)} aria-expanded={showDone}>
              <Icon name="chevron" size={18} className={showDone ? "rot180" : ""} />
              {tr`Terminés (${done.length})`}
            </button>
            {showDone && <ul className="agent-list">{done.map(row)}</ul>}
          </>
        )}
        {(showDone || done.length === 0) && !showOld && contractAtLeast(server?.contractVersion, 3) && (
          <button type="button" className="done-toggle" onClick={() => void loadOldSessions().then(() => setShowDone(true))}>
            <Icon name="list" size={18} />
            {tr`Afficher les sessions de plus de 7 jours`}
          </button>
        )}
      </div>

      <nav className="sidebar-tabs" aria-label="Sections">
        <button type="button" className={`tab${tab === "agents" ? " on" : ""}`} aria-current={tab === "agents" ? "page" : undefined} onClick={backToChat}>
          <Icon name="reply" size={18} />
          Agents
        </button>
        <button type="button" className={`tab${tab === "projects" ? " on" : ""}`} aria-current={tab === "projects" ? "page" : undefined} onClick={() => navigate("/new")}>
          <Icon name="list" size={18} />
          {tr`Projets`}
        </button>
        <button type="button" className={`tab${tab === "mac" ? " on" : ""}`} aria-current={tab === "mac" ? "page" : undefined} onClick={() => navigate("/mac")}>
          <Icon name="monitor" size={18} />
          {hostTitle()}
        </button>
      </nav>
      <PhoneTabs current="agents" />
      <div className="sidebar-nav">
        <VoiceButton target={selectedId} />
        <button type="button" className="icon-btn" aria-label={tr`Réglages`} title={tr`Réglages`} onClick={() => navigate("/settings")}>
          <Icon name="settings" />
        </button>
        <button type="button" className="icon-btn" aria-label={tr`Plein écran`} title={tr`Plein écran`} onClick={toggleFullscreen}>
          <Icon name="expand" />
        </button>
      </div>
    </aside>
  );
}
