import { useEffect, useRef, useState } from "react";
import { contractAtLeast, type EffortLevel, type PermissionMode, type Session } from "../api/types";
import { closeSession, resumeSession, showOnMac, updateSession as patchSession, continueWith } from "../hub";
import { useHub } from "../store";
import { Icon } from "./Icon";
import { openOnMac } from "../lib/system";
import { defaultMode, EFFORT_LABEL, modeLabel, reasoningLabel, sessionModeOptions, shortModel, agentName, CLI_COMPANY, CLI_NAME, cliLabel, isCli } from "../lib/modes";
import { usd } from "../lib/format";
import { navigate } from "../router";
import { canCloseSession } from "../lib/sessions";
import { hostName, shortPath } from "../lib/host";
import { tr } from "../lib/i18n";

export { modeLabel };

/** Menu « … » de la conversation : mode de permission, renommer, fermer. */
export function SessionMenu({ session }: { session: Session }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const server = useHub((s) => s.server);
  const engines = useHub((s) => s.engines);
  const canPatch = contractAtLeast(server?.contractVersion, 3);
  const canOpen = contractAtLeast(server?.contractVersion, 4);
  const isSdk = session.source === "sdk";
  const v5 = contractAtLeast(server?.contractVersion, 5);
  const done = session.status === "done";
  // v0.5 : fenêtre Terminal sur le Mac (tmux / Terminal, pas SDK) ; reprise d'une session terminée dans un terminal
  const hasTerminal = server?.features?.terminal !== false; // v0.15 : pas de tmux sous Windows
  const canShow = v5 && hasTerminal && !isSdk && !done;
  const canResume = v5 && done && session.engine !== "hermes" && (hasTerminal || !isSdk); // Hermes : pas de terminal (reprise par un nouveau message)
  // SDK ; tmux créée par le hub (v0.5) ; toute tmux (v0.7). Jamais « terminal » hors tmux.
  const canClose = canCloseSession(session, server?.contractVersion);
  // v0.9 : modèle (Claude et Hermes) et effort (Claude) ; pas pour les sessions Terminal hors tmux ni terminées
  const hermes = session.engine === "hermes";
  const tuneEngine = engines?.find((e) => e.id === (hermes ? "hermes" : "claude"));
  const tuneModels = tuneEngine?.models ?? [];
  // Gemini, Codex : modèle choisi au lancement (ou /model dans le terminal)
  const canTune = !isCli(session.engine) && contractAtLeast(server?.contractVersion, 9) && session.source !== "terminal" && !done && tuneModels.length > 0;
  // la session porte l'id complet (« claude-opus-5-5 ») ou l'alias choisi : retrouver l'entrée correspondante
  const currentModel = tuneModels.find((m) => m.id === session.model || m.resolvedModel === session.model);
  const currentModelId = currentModel?.id ?? session.model ?? "";
  const tuneReasonings = currentModel?.reasoningOptions ?? [];
  const tuneEfforts = (currentModel ?? tuneModels.find((m) => m.id === "default"))?.effortLevels ?? [];

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);

  const setMode = async (m: PermissionMode) => {
    setOpen(false);
    if (m !== session.permissionMode) await patchSession(session.id, { permissionMode: m });
  };
  const rename = async () => {
    setOpen(false);
    const t = prompt(tr`Nouveau titre`, session.title);
    if (t && t.trim() && t.trim() !== session.title) await patchSession(session.id, { title: t.trim().slice(0, 80) });
  };
  const close = () => {
    setOpen(false);
    if (confirm(tr`Fermer cette session ? L'historique reste consultable et elle pourra être reprise.`)) void closeSession(session.id);
  };

  const resume = async () => {
    setOpen(false);
    const s = await resumeSession(session, defaultMode(server?.contractVersion));
    if (s) navigate(`/s/${s.id}`, true);
  };

  // v0.17 : « Continuer avec… » — les autres IA disponibles ; pas pendant un tour (deux agents sur les mêmes fichiers)
  const others = contractAtLeast(server?.contractVersion, 17)
    ? (["gemini", "codex", "claude"] as const).filter((id) => id !== (session.engine ?? "claude") && engines?.some((e) => e.id === id && e.available))
    : [];
  const working = session.status === "running" || session.status === "waiting_permission";
  const handOver = async (engine: "claude" | "gemini" | "codex") => {
    setOpen(false);
    const [name, company] = isCli(engine) ? [CLI_NAME[engine], CLI_COMPANY[engine]] : ["Claude", "Anthropic"];
    const instruction = prompt(tr`Continuer avec ${name} : un résumé de cette conversation est envoyé à ${company}, et ${name} pourra lire le projet. Consigne (facultatif) :`, "");
    if (instruction === null) return;
    const s = await continueWith(session, engine, instruction.trim());
    if (s) navigate(`/s/${s.id}`, true);
  };

  const hasItems = others.length > 0 || canPatch || canOpen || canClose || canShow || canResume || canTune;
  if (!hasItems) return null;

  return (
    <div className="menu-wrap" ref={ref}>
      <button type="button" className="icon-btn" aria-label={tr`Plus d'actions`} aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((v) => !v)}>
        <Icon name="think" />
      </button>
      {open && <div className="menu-backdrop" aria-hidden="true" onClick={() => setOpen(false)} />}
      {open && (
        <div className="menu" role="menu">
          <div className="menu-info">
            <span className="menu-info-path">{shortPath(session.projectPath)}</span>
            <span>
              {[
                session.engine === "hermes" ? `Hermes · ${shortModel(session.model)}` : isCli(session.engine) ? cliLabel(session.engine, session.model) : session.model ? shortModel(session.model) : null,
                session.engine !== "hermes" && session.effort ? `effort ${EFFORT_LABEL[session.effort].toLowerCase()}` : null,
                isSdk ? modeLabel(session.permissionMode, session.engine) : null,
                session.stats.turns ? tr`${session.stats.turns} tour${session.stats.turns > 1 ? "s" : ""}${session.engine === "hermes" || isCli(session.engine) ? "" : ` · ${usd(session.stats.costUsd)}`}` : null,
                session.context?.sizeTokens ? tr`contexte ${Math.round((100 * session.context.usedTokens) / session.context.sizeTokens)} %` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
          {canPatch && isSdk && (
            <>
              <div className="menu-label">Permissions</div>
              {sessionModeOptions(session, server?.contractVersion, engines).map((m) => (
                <button key={m.value} type="button" role="menuitemradio" aria-checked={session.permissionMode === m.value} className="menu-item" onClick={() => setMode(m.value)}>
                  <span className="menu-check">{session.permissionMode === m.value && <Icon name="done" size={16} />}</span>
                  <span className="menu-text">
                    <span>{m.label}</span>
                    <small>{m.hint}</small>
                  </span>
                </button>
              ))}
              <div className="menu-sep" />
            </>
          )}
          {canTune && (
            <>
              <div className="menu-label">{tr`Modèle${!hermes && tuneEfforts.length ? tr` et effort` : ""}`}</div>
              <div className="menu-fields">
                <select
                  className="field"
                  aria-label={tr`Modèle`}
                  value={currentModelId}
                  onChange={(e) => {
                    setOpen(false);
                    void patchSession(session.id, { model: e.target.value });
                  }}
                >
                  {!tuneModels.some((m) => m.id === currentModelId) && <option value={currentModelId}>{session.model ?? tr`Par défaut`}</option>}
                  {tuneModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                {hermes && tuneReasonings.length > 0 && (
                  <select
                    className="field"
                    aria-label={tr`Réflexion`}
                    value={session.reasoning ?? ""}
                    onChange={(e) => {
                      setOpen(false);
                      if (e.target.value) void patchSession(session.id, { reasoning: e.target.value });
                    }}
                  >
                    {!session.reasoning && <option value="">{tr`Réflexion par défaut`}</option>}
                    {tuneReasonings.map((x) => (
                      <option key={x} value={x}>
                        {tr`Réflexion : ${reasoningLabel(x)}`}
                      </option>
                    ))}
                  </select>
                )}
                {!hermes && tuneEfforts.length > 0 && (
                  <select
                    className="field"
                    aria-label="Effort"
                    value={session.effort ?? ""}
                    onChange={(e) => {
                      setOpen(false);
                      if (e.target.value) void patchSession(session.id, { effort: e.target.value as EffortLevel });
                    }}
                  >
                    {!session.effort && <option value="">{tr`Effort par défaut`}</option>}
                    {tuneEfforts.map((x) => (
                      <option key={x} value={x}>
                        {tr`Effort : ${EFFORT_LABEL[x]}`}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {session.source === "tmux" && session.status === "running" && <small className="menu-note">{tr`Appliqué entre deux tours seulement.`}</small>}
              <div className="menu-sep" />
            </>
          )}
          {canShow && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                void showOnMac(session.id);
              }}
            >
              <span className="menu-check">
                <Icon name="terminal" size={16} />
              </span>
              <span className="menu-text">{tr`Voir sur le ${hostName()}`}</span>
            </button>
          )}
          {others.map((id) => (
            <button key={id} type="button" role="menuitem" className="menu-item" disabled={working} onClick={() => void handOver(id)}>
              <span className="menu-check">
                <Icon name="agent" size={16} />
              </span>
              <span className="menu-text">
                <span>{tr`Continuer avec ${agentName(id)}…`}</span>
                <small>{working ? tr`possible à la fin du tour` : tr`nouvelle session, avec un résumé du travail`}</small>
              </span>
            </button>
          ))}
          {canResume && (
            <button type="button" role="menuitem" className="menu-item" onClick={resume}>
              <span className="menu-check">
                <Icon name="terminal" size={16} />
              </span>
              <span className="menu-text">
                <span>{hasTerminal ? tr`Reprendre dans un terminal` : tr`Reprendre dans le hub`}</span>
                <small>{hasTerminal ? tr`même conversation, fenêtre ouverte sur le ${hostName()}` : tr`même conversation, pilotée d'ici`}</small>
              </span>
            </button>
          )}
          {canOpen && (
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                void openOnMac({ path: session.projectPath, app: "Visual Studio Code" }, tr`Projet ouvert dans VS Code sur le ${hostName()}`);
              }}
            >
              <span className="menu-check">
                <Icon name="monitor" size={16} />
              </span>
              <span className="menu-text">{tr`Ouvrir dans VS Code (${hostName()})`}</span>
            </button>
          )}
          {canPatch && session.source !== "terminal" && (
            <button type="button" role="menuitem" className="menu-item" onClick={rename}>
              <span className="menu-check">
                <Icon name="edit" size={16} />
              </span>
              <span className="menu-text">{tr`Renommer`}</span>
            </button>
          )}
          {canClose && (
            <button type="button" role="menuitem" className="menu-item menu-danger" onClick={close}>
              <span className="menu-check">
                <Icon name="close" size={16} />
              </span>
              <span className="menu-text">{tr`Fermer la session`}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
