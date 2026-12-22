import { useEffect, useMemo, useState } from "react";
import { useHub } from "../store";
import { activityOf, needsYou } from "../lib/activity";
import { browserSpeechAvailable, cancelVoice, sendVoice, setVoiceTarget, setVoiceText } from "../voice";
import { AgentAvatar } from "./AgentAvatar";
import { VoiceButton } from "./VoiceButton";
import { Icon } from "./Icon";
import { hostName } from "../lib/host";
import { tr } from "../lib/i18n";

function Timer({ since }: { since?: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - (since ?? now)) / 1000));
  return <span className="voice-timer">{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`}</span>;
}

/** Panneau de dictée : enregistrement → transcription → relecture (texte modifiable + choix de l'agent) → envoi. */
export function VoiceSheet() {
  const v = useHub((s) => s.voice);
  const sessions = useHub((s) => s.sessions);
  const lastTool = useHub((s) => s.lastTool);
  const [sending, setSending] = useState(false);

  const targets = useMemo(
    () =>
      Object.values(sessions)
        .filter((s) => s.status !== "done" || s.id === v.target)
        .sort((a, b) => (needsYou(a) === needsYou(b) ? b.updatedAt.localeCompare(a.updatedAt) : needsYou(a) ? -1 : 1)),
    [sessions, v.target],
  );

  useEffect(() => {
    if (v.phase === "idle") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && v.phase !== "recording") cancelVoice();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [v.phase]);

  if (v.phase === "idle") return null;

  const canBrowser = browserSpeechAvailable();
  // en erreur : redicter via le navigateur ; une fois une dictée navigateur commencée, on reste dans ce mode
  const browserMode = (v.phase === "error" && canBrowser) || v.engine === "browser";
  const holdVisible = v.phase === "review" || v.phase === "recording" || (v.phase === "error" && canBrowser);

  const targetSession = v.target && v.target !== "new" ? sessions[v.target] : undefined;
  const sendLabel = v.target === "new" ? tr`Créer un agent avec ce texte` : targetSession ? tr`Envoyer à « ${targetSession.title} »` : tr`Choisis un agent`;

  return (
    <div className={`sheet-backdrop${v.phase === "recording" ? " passive" : ""}`}>
      <section className="sheet" role="dialog" aria-modal="true" aria-label={tr`Dictée`}>
        {v.phase === "recording" && (
          <div className="voice-live">
            <span className="voice-orb" style={{ transform: `scale(${1 + v.level * 0.6})` }}>
              <Icon name="mic" size={36} />
            </span>
            <Timer since={v.startedAt} />
            {v.engine === "browser" && v.interim && <p className="voice-interim">{v.interim}</p>}
            <p className="voice-hint">
              {tr`${v.engine === "browser" ? tr`Dictée du navigateur (service en ligne Microsoft) · ` : ""}Relâche le bouton pour terminer`}
            </p>
          </div>
        )}

        {v.phase === "transcribing" && (
          <div className="voice-live">
            <span className="spinner voice-spinner" />
            <p className="voice-hint">{tr`Transcription sur le ${hostName()}…`}</p>
            <button type="button" className="btn btn-outline" onClick={cancelVoice}>
              {tr`Annuler`}
            </button>
          </div>
        )}

        {v.phase === "error" && (
          <div className="voice-live">
            <p className="voice-error">{v.error}</p>
            {canBrowser && <p className="voice-hint">{tr`Tu peux redicter avec le navigateur (service en ligne de Microsoft).`}</p>}
            <button type="button" className="btn btn-outline" onClick={cancelVoice}>
              {tr`Fermer`}
            </button>
          </div>
        )}

        {v.phase === "review" && (
          <div className="voice-review">
            <div className="sheet-head">
              <h2 className="sheet-title">{tr`Relis avant d'envoyer`}</h2>
              <button type="button" className="icon-btn" aria-label={tr`Annuler la dictée`} onClick={cancelVoice}>
                <Icon name="close" />
              </button>
            </div>
            <label htmlFor="voice-text" className="sr-only">
              {tr`Texte dicté`}
            </label>
            <textarea id="voice-text" className="field field-area voice-text" rows={4} value={v.text} onChange={(e) => setVoiceText(e.target.value)} />

            <h3 className="label">{tr`Envoyer à`}</h3>
            <div className="target-list" role="radiogroup" aria-label={tr`Agent destinataire`}>
              {targets.map((s) => {
                const a = activityOf(s, lastTool[s.id]);
                const on = v.target === s.id;
                // tmux : le Mac refuse (409) tant qu'un dialogue est ouvert dans le terminal ou si claude est arrêté
                // v0.5 : session Terminal hors tmux = lecture seule
                const readOnly = s.source === "terminal";
                const blocked = readOnly || (s.source === "tmux" && (s.status === "waiting_permission" || s.status === "done"));
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={blocked}
                    className={`target${on ? " on" : ""}`}
                    onClick={() => setVoiceTarget(s.id)}
                  >
                    <AgentAvatar a={a} size={36} />
                    <span className="target-body">
                      <span className="target-title">{s.title}</span>
                      <span className={`target-sub tone-${a.tone}`}>{readOnly ? tr`lecture seule (Terminal du ${hostName()})` : blocked ? tr`terminal occupé : réponds-y d'abord` : a.label}</span>
                    </span>
                  </button>
                );
              })}
              <button type="button" role="radio" aria-checked={v.target === "new"} className={`target${v.target === "new" ? " on" : ""}`} onClick={() => setVoiceTarget("new")}>
                <span className="avatar" style={{ width: 36, height: 36 }}>
                  <Icon name="plus" size={18} />
                </span>
                <span className="target-body">
                  <span className="target-title">{tr`Nouvel agent`}</span>
                  <span className="target-sub">{tr`choisir le projet ensuite`}</span>
                </span>
              </button>
            </div>

            <div className="sheet-actions">
              <button type="button" className="btn btn-outline btn-lg" onClick={cancelVoice}>
                {tr`Annuler`}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-lg sheet-send"
                disabled={!v.text.trim() || !v.target || sending}
                onClick={async () => {
                  setSending(true);
                  await sendVoice();
                  setSending(false);
                }}
              >
                {sendLabel}
              </button>
            </div>
          </div>
        )}

        {/* Bouton de redictée à une place FIXE : s'il disparaissait pendant l'appui, l'enregistrement s'arrêterait aussitôt. */}
        {holdVisible && (
          <div className="sheet-hold">
            <VoiceButton
              target={v.target}
              forceBrowser={browserMode}
              label={browserMode ? tr`Maintenir pour redicter (navigateur)` : tr`Maintenir pour redicter`}
            />
          </div>
        )}
      </section>
    </div>
  );
}
