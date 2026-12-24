import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { contractAtLeast, type EffortLevel, type EngineId, type EngineModel, type PermissionMode, type Project, type ProjectConversation, type Session } from "../api/types";
import { createSession, projectConversations, refreshEngines, refreshProjects, togglePin, warmupHermes } from "../hub";
import { store, useHub } from "../store";
import { backToChat, navigate } from "../router";
import { activityOf } from "../lib/activity";
import { openOnMac } from "../lib/system";
import { ago } from "../lib/format";
import { AgentAvatar } from "./AgentAvatar";
import { Icon } from "./Icon";
import { useFixedHead } from "../lib/fixedHead";
import { agentName, CLI_COMPANY, CLI_NAME, cliModeOptions, defaultMode, EFFORT_LABEL, hermesModeOptions, isCli, modeOptions, reasoningLabel, shortModel } from "../lib/modes";
import { isPhone } from "../lib/viewport";
import { hostName, isWindowsHost, fileManagerName, shortPath } from "../lib/host";
import { lang, tr } from "../lib/i18n";

const DAY = 86400000;

/** « Qwen3.8 27B · chargé · vision · 4bit · 128k » */
function modelLabel(m: EngineModel): string {
  const bits = [m.name || m.id];
  if (m.loaded) bits.push(tr`chargé`);
  if (m.vision) bits.push("vision");
  if (m.quantization) bits.push(m.quantization);
  if (m.contextLength) bits.push(`${Math.round(m.contextLength / 1000)}k`);
  return bits.join(" · ");
}

/** Dernière activité connue : celle du Mac (v0.6) ou, à défaut, la dernière session vue par le hub. */
function recencyOf(p: Project, sessions: Session[]): number {
  let t = Math.max(Date.parse(p.lastActivityAt ?? "") || 0, Date.parse(p.lastClaudeAt ?? "") || 0);
  for (const s of sessions) if (s.projectId === p.id) t = Math.max(t, Date.parse(s.updatedAt) || 0);
  return t;
}

/** minuscules sans accents, pour la recherche */
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Emplacement lisible du dossier : rien pour ~/Desktop/<projet>, sinon le dossier parent (« ~/Documents/clients »). */
export function locationOf(path: string): string {
  const home = shortPath(path);
  const cut = Math.max(home.lastIndexOf("/"), home.lastIndexOf("\\"));
  if (home === "~" || cut < 0) return "";
  const parent = home.slice(0, cut) || "/";
  return /^~[\\/]Desktop$/.test(parent) ? "" : parent;
}

type Row = { p: Project; recency: number };
type Section = { title: string; rows: Row[] };

/**
 * Projets du Mac : trouver vite un dossier et y ouvrir Claude Code en un toucher.
 * Bouton « Claude » de chaque ligne = terminal Claude Code dans le dossier (v0.6 : sans prompt ; v0.5 : prompt d'abord).
 * Toucher la ligne = détail sur place (agents en cours, conversations passées, nouvel agent avec un prompt).
 */
export function Launcher({ initialProjectId }: { initialProjectId?: string }) {
  const pageHeadRef = useFixedHead<HTMLElement>();
  const projects = useHub((s) => s.projects);
  const sessionsMap = useHub((s) => s.sessions);
  const lastTool = useHub((s) => s.lastTool);
  const conn = useHub((s) => s.conn);
  const server = useHub((s) => s.server);
  const contract = server?.contractVersion;
  const canOpen = contractAtLeast(contract, 4);
  const canTerminal = contractAtLeast(contract, 5) && server?.features?.terminal !== false; // v0.15 : pas de tmux sous Windows
  const oneTap = contractAtLeast(contract, 6); // terminal sans prompt + conversations passées
  const resumeIn = canTerminal ? ("terminal" as const) : ("sdk" as const); // v0.15 : reprise possible dans le hub
  const sessions = useMemo(() => Object.values(sessionsMap), [sessionsMap]);
  const pins = useHub((s) => s.settings.pinnedProjects ?? []);

  const [projectId, setProjectId] = useState<string>(initialProjectId ?? "");
  // texte dicté envoyé vers « Nouvel agent » : consommé une seule fois
  const [prompt, setPrompt] = useState(() => {
    const p = store.get().newAgentPrompt ?? "";
    if (p) store.set({ newAgentPrompt: undefined });
    return p;
  });
  // v0.9 : moteur (Claude Code par défaut, ou Hermes sur un modèle local de LM Studio)
  const v9 = contractAtLeast(contract, 9);
  const engines = useHub((s) => s.engines);
  const hermesEngine = v9 ? engines?.find((e) => e.id === "hermes") : undefined;
  // v0.17 : le serveur ne propose que les IA choisies à l'installation, la préférée d'abord
  const claudeOffered = !engines || engines.some((e) => e.id === "claude");
  const [pickedEngine, setEngine] = useState<EngineId | null>(null);
  const engine: EngineId = pickedEngine ?? engines?.find((e) => e.available && (canTerminal || !isCli(e.id)))?.id ?? "claude";
  const hermes = engine === "hermes" && !!hermesEngine?.available;
  // v0.17 : Gemini et Codex, toujours dans un terminal
  const cliEngines = v9 && canTerminal ? (engines ?? []).filter((e) => isCli(e.id)) : [];
  const cli = cliEngines.find((e) => e.id === engine && e.available);
  const cliModels = cli?.models ?? [];
  const [pickedCliModel, setCliModel] = useState("");
  const cliModel = cliModels.find((m) => m.id === pickedCliModel);
  const cliEfforts = cliModel?.effortLevels ?? [];
  const [pickedCliEffort, setCliEffort] = useState<EffortLevel | null>(null);
  const cliEffort = pickedCliEffort && cliEfforts.includes(pickedCliEffort) ? pickedCliEffort : (cliModel?.defaultEffort ?? null);
  const models = useMemo(() => [...(hermesEngine?.models ?? [])].sort((a, b) => Number(b.loaded) - Number(a.loaded) || a.name.localeCompare(b.name)), [hermesEngine]);
  const [pickedModel, setModel] = useState<string>("");
  const model = models.some((m) => m.id === pickedModel) ? pickedModel : hermesEngine?.defaultModel && models.some((m) => m.id === hermesEngine.defaultModel) ? hermesEngine.defaultModel : models[0]?.id ?? "";
  useEffect(() => {
    if (v9 && conn === "connected") void refreshEngines(); // LM Studio a pu être lancé / un modèle chargé entre-temps
  }, [v9, conn]);
  // v0.10 : niveau de réflexion du modèle Hermes
  const reasonings = models.find((m) => m.id === model)?.reasoningOptions ?? [];
  const [pickedReasoning, setReasoning] = useState<string | null>(null);
  const reasoning = pickedReasoning && reasonings.includes(pickedReasoning) ? pickedReasoning : (models.find((m) => m.id === model)?.defaultReasoning ?? null);
  // Hermes : préchauffer le modèle choisi pendant que l'utilisateur tape, puis suivre l'état du cache
  const modelCache = models.find((m) => m.id === model)?.cache;
  useEffect(() => {
    if (!hermes || !model || modelCache === "warm" || modelCache === "warming") return;
    void warmupHermes(model, projects.find((p) => p.id === projectId)?.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hermes, model]);
  useEffect(() => {
    if (!hermes || modelCache !== "warming") return;
    const t = window.setInterval(() => void refreshEngines(), 5000);
    return () => window.clearInterval(t);
  }, [hermes, modelCache]);

  // v0.9 : modèle et effort de Claude ("" / null = réglages Claude Code de l'utilisateur)
  const claudeEngine = v9 ? engines?.find((e) => e.id === "claude") : undefined;
  const claudeModels = claudeEngine?.models ?? [];
  const [claudeModel, setClaudeModel] = useState("");
  const cm = claudeModels.find((m) => m.id === (claudeModel || "default")) ?? claudeModels[0];
  const efforts = cm?.effortLevels ?? [];
  const [pickedEffort, setEffort] = useState<EffortLevel | null>(null);
  const effort = pickedEffort && efforts.includes(pickedEffort) ? pickedEffort : (cm?.defaultEffort ?? null);

  const modes = hermes ? hermesModeOptions(hermesEngine) : cli ? cliModeOptions(cli) : modeOptions(contract);
  const [picked, setMode] = useState<PermissionMode | null>(null);
  // tant que l'utilisateur n'a rien choisi : le mode le plus automatique (suit la version du serveur / le moteur)
  const mode = picked && modes.some((m) => m.value === picked) ? picked : hermes ? hermesEngine!.defaultPermissionMode : cli ? cli.defaultPermissionMode : defaultMode(contract);
  const [inTerminal, setInTerminal] = useState(false);
  const [busy, setBusy] = useState<string | null>(null); // id du projet en cours de lancement
  const [filter, setFilter] = useState("");
  const [convs, setConvs] = useState<Record<string, ProjectConversation[] | "loading" | null>>({});
  const detailRef = useRef<HTMLDivElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const connected = conn === "connected";

  useEffect(() => {
    if (connected) void refreshProjects();
  }, [connected]);

  // clavier/souris : la recherche prend le focus tout de suite (pas sur tablette, pour ne pas sortir le clavier)
  useEffect(() => {
    if (window.matchMedia?.("(pointer: fine)").matches) searchRef.current?.focus();
  }, []);

  const now = Date.now();
  const sections: Section[] = useMemo(() => {
    const q = norm(filter.trim());
    const all = projects
      .map((p) => ({ p, recency: recencyOf(p, sessions) }))
      .sort((a, b) => b.p.activeSessions - a.p.activeSessions || b.recency - a.recency || a.p.name.localeCompare(b.p.name, lang));
    if (q) {
      // recherche : nom qui commence par… > nom qui contient… > chemin qui contient… ; à égalité, le plus récent
      const rank = (p: Project) => {
        const n = norm(p.name);
        if (n.startsWith(q)) return 0;
        if (n.includes(q)) return 1;
        if (norm(p.path).includes(q) || norm(p.group ?? "").includes(q)) return 2;
        return -1;
      };
      const rows = all.map((r) => ({ r, k: rank(r.p) })).filter((x) => x.k >= 0).sort((a, b) => a.k - b.k).map((x) => x.r);
      return rows.length ? [{ title: tr`${rows.length} résultat${rows.length > 1 ? "s" : ""}`, rows }] : [];
    }
    // sans recherche : épinglés d'abord, puis classé par dernière utilisation
    const buckets: [string, (r: Row) => boolean][] = [
      [tr`Épinglés`, (r) => pins.includes(r.p.id)],
      [tr`En cours`, (r) => r.p.activeSessions > 0],
      [tr`Cette semaine`, (r) => r.recency > now - 7 * DAY],
      [tr`Ce mois-ci`, (r) => r.recency > now - 31 * DAY],
      [tr`Plus ancien`, (r) => r.recency > 0],
      [tr`Jamais utilisé avec un agent`, () => true],
    ];
    const out = new Map<string, Row[]>();
    for (const r of all) {
      const title = !r.p.exists ? tr`Dossiers introuvables` : buckets.find(([, test]) => test(r))![0];
      out.set(title, [...(out.get(title) ?? []), r]);
    }
    const order = [...buckets.map(([t]) => t), tr`Dossiers introuvables`];
    return order.filter((t) => out.has(t)).map((t) => ({ title: t, rows: out.get(t)! }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, sessions, filter, pins]);

  const project = projects.find((p) => p.id === projectId);
  const projectSessions = sessions.filter((s) => s.projectId === projectId && s.status !== "done").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const canLaunch = !!project && prompt.trim().length > 0 && !busy && connected;

  // conversations passées (v0.6), chargées à l'ouverture du détail
  useEffect(() => {
    if (!oneTap || !projectId || convs[projectId] !== undefined) return;
    setConvs((c) => ({ ...c, [projectId]: "loading" }));
    void projectConversations(projectId).then((list) => setConvs((c) => ({ ...c, [projectId]: list })));
  }, [oneTap, projectId, convs]);

  // options du lanceur : dépliées sur PC, repliées sur téléphone (résumé d'une ligne)
  const [showOpts, setShowOpts] = useState(() => !isPhone());
  const optsSummary = [
    hermes ? `Hermes · ${shortModel(model)}` : cli ? (cliModel?.name ?? cli.name) : claudeModel ? (claudeModels.find((m) => m.id === claudeModel)?.name ?? claudeModel) : "Claude Code",
    cli && cliEffort ? EFFORT_LABEL[cliEffort] : !hermes && !cli && effort ? EFFORT_LABEL[effort] : null,
    hermes && reasoning ? tr`réflexion ${reasoningLabel(reasoning).toLowerCase()}` : null,
    modes.find((m) => m.value === mode)?.label,
    cli ? "terminal" : !hermes && canTerminal ? (inTerminal ? "terminal" : "hub") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const toggle = (p: Project) => {
    setProjectId((cur) => (cur === p.id ? "" : p.id));
    requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  };

  const start = async (p: Project, body: Omit<Parameters<typeof createSession>[0], "projectPath">) => {
    setBusy(p.id);
    const s = await createSession({ projectPath: p.path, permissionMode: mode, ...body });
    setBusy(null);
    if (s) navigate(`/s/${s.id}`, true);
  };

  /** Agent du bouton rapide : le premier proposé qui sait ouvrir un terminal. */
  const quick: EngineId = engines?.find((e) => e.available && (e.id === "claude" || (canTerminal && isCli(e.id))))?.id ?? "claude";
  /** Bouton rapide d'une ligne : terminal de l'agent préféré dans le dossier. */
  const quickClaude = (p: Project) => {
    if (isCli(quick)) return void start(p, { runIn: "terminal", engine: quick, permissionMode: "auto" });
    if (oneTap) return void start(p, { runIn: "terminal" });
    // v0.5 : le Mac exige un premier message → on ouvre le détail, « Dans un terminal » choisi, curseur dans le prompt
    setProjectId(p.id);
    if (canTerminal) setInTerminal(true);
    requestAnimationFrame(() => {
      detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      promptRef.current?.focus();
    });
  };

  const launch = () => {
    if (!project) return;
    if (hermes)
      return void start(project, {
        prompt: prompt.trim(),
        engine: "hermes",
        runIn: "sdk",
        ...(model ? { model } : {}),
        ...(pickedReasoning && reasoning ? { reasoning } : {}),
      });
    if (cli)
      return void start(project, {
        prompt: prompt.trim(),
        engine: cli.id,
        runIn: "terminal",
        ...(cliModel ? { model: cliModel.id } : {}),
        ...(pickedCliEffort && cliEffort ? { effort: cliEffort } : {}),
      });
    void start(project, {
      prompt: prompt.trim(),
      ...(canTerminal && inTerminal ? { runIn: "terminal" as const } : {}),
      ...(claudeModel ? { model: claudeModel } : {}),
      ...(pickedEffort && effort ? { effort } : {}),
    });
  };

  const meta = (r: Row) => {
    const p = r.p;
    const bits: (string | null)[] = [locationOf(p.path) || null, p.gitBranch ?? (p.git === false ? tr`pas de git` : null)];
    if (p.activeSessions > 0) bits.push(`${p.activeSessions} agent${p.activeSessions > 1 ? "s" : ""}`);
    else if (r.recency) bits.push(ago(new Date(r.recency).toISOString(), now));
    const talks = p.agents ? p.agents.reduce((n, a) => n + a.conversations, 0) : (p.claudeConversations ?? 0);
    if (talks) bits.push(`${talks} conversation${talks > 1 ? "s" : ""}`);
    // autres agents déjà utilisés dans ce dossier (v0.17)
    const others = (p.agents ?? []).flatMap((a) => (isCli(a.engine) ? [CLI_NAME[a.engine]] : []));
    if (others.length) bits.push(others.join(", "));
    if (p.stack?.length) bits.push(p.stack.slice(0, 2).join(", "));
    if (!p.exists) bits.push(tr`dossier introuvable`);
    return bits.filter(Boolean).join(" · ");
  };

  const detail = (p: Project) => {
    const list = convs[p.id];
    // sous le bouton Lancer : agents en cours, conversations passées, raccourcis (VS Code, Finder, épingler)
    const extras = (
      <>
        <div className="launch-head">
          <span className="hint proj-path">{shortPath(p.path)}</span>
          <div className="row-actions">
            <button type="button" className={`btn btn-outline${pins.includes(p.id) ? " btn-on" : ""}`} aria-pressed={pins.includes(p.id)} onClick={() => togglePin(p.id)}>
              <Icon name="pin" size={18} />
              {pins.includes(p.id) ? tr`Épinglé` : tr`Épingler`}
            </button>
          </div>
          {canOpen && (
            <div className="row-actions">
              <button type="button" className="btn btn-outline" onClick={() => openOnMac({ path: p.path, app: "Visual Studio Code" }, tr`Ouvert dans VS Code sur le ${hostName()}`)}>
                {tr`Ouvrir dans VS Code`}
              </button>
              <button type="button" className="btn btn-outline" onClick={() => openOnMac({ path: p.path }, tr`Ouvert dans ${isWindowsHost() ? tr`l'Explorateur` : tr`le ${fileManagerName()}`}`)}>
                {fileManagerName()}
              </button>
            </div>
          )}
        </div>

        {projectSessions.length > 0 && (
          <>
            <h4 className="label">{tr`En cours`}</h4>
            <div className="project-sessions">
              {projectSessions.map((s) => (
                <button key={s.id} type="button" className="target" onClick={() => navigate(`/s/${s.id}`)}>
                  <AgentAvatar a={activityOf(s, lastTool[s.id])} size={36} />
                  <span className="target-body">
                    <span className="target-title">{s.title}</span>
                    <span className="target-sub">{activityOf(s, lastTool[s.id]).label}</span>
                  </span>
                </button>
              ))}
            </div>
          </>
        )}

        {oneTap && (
          <>
            <h4 className="label">{tr`Conversations passées`}</h4>
            {list === "loading" && <p className="hint">{tr`Chargement…`}</p>}
            {list === null && <p className="hint">{tr`Indisponibles pour ce projet.`}</p>}
            {Array.isArray(list) && list.length === 0 && <p className="hint">{tr`Aucune conversation Claude Code dans ce dossier.`}</p>}
            {Array.isArray(list) && list.length > 0 && (
              <div className="conv-list">
                {list.slice(0, 8).map((c) => (
                  <button
                    key={c.claudeSessionId}
                    type="button"
                    className="conv-item"
                    disabled={!connected || !!busy || (!!c.open && !c.sessionId)}
                    onClick={() =>
                      // déjà ouverte : on va dessus au lieu de la rouvrir (le Mac refuserait, 409)
                      c.open && c.sessionId
                        ? navigate(`/s/${c.sessionId}`)
                        : void start(p, { runIn: resumeIn, resumeFrom: c.sessionId ?? `claude:${c.claudeSessionId}` })
                    }
                  >
                    <span className="conv-item-title">{c.title || tr`Sans titre`}</span>
                    <span className="conv-item-meta">
                      {ago(c.updatedAt, now)} · {c.messageCount} message{c.messageCount > 1 ? "s" : ""}
                    </span>
                    <span className="conv-item-go">{c.open ? (c.sessionId ? tr`Ouverte · voir` : tr`Déjà ouverte`) : tr`Reprendre`}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </>
    );
    return (
      <div ref={detailRef} className="launch-form proj-detail">
        {/* téléphone : le détail s'ouvre en plein écran, avec son en-tête */}
        <div className="proj-detail-head">
          <button type="button" className="icon-btn" aria-label={tr`Fermer le projet`} onClick={() => setProjectId("")}>
            <Icon name="back" />
          </button>
          <div className="proj-detail-title">
            <strong>{p.name}</strong>
            <span>{shortPath(p.path)}</span>
          </div>
        </div>
        <h4 className="label">
          <label htmlFor="new-prompt">{tr`Nouvel agent avec une consigne`}</label>
        </h4>
        <textarea
          id="new-prompt"
          ref={promptRef}
          className="field field-area"
          rows={4}
          value={prompt}
          placeholder={tr`Ex. : Ajoute la pagination à la liste des commandes et les tests qui vont avec.`}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && canLaunch) launch();
          }}
        />

        {/* téléphone : options repliées derrière un résumé d'une ligne (les défauts conviennent presque toujours) */}
        <button type="button" className="opts-toggle" aria-expanded={showOpts} onClick={() => setShowOpts((v) => !v)}>
          <span className="opts-toggle-label">Options</span>
          <span className="opts-toggle-sum">{optsSummary}</span>
          <Icon name="chevron" size={16} className={showOpts ? "rot180" : ""} />
        </button>
        {showOpts && (
        <div className="opts">
        {(hermesEngine || cliEngines.length > 0) && (
          <>
            <h4 className="label">{tr`Moteur`}</h4>
            <div className="segmented" role="radiogroup" aria-label={tr`Moteur`}>
              {claudeOffered && (
              <button type="button" role="radio" aria-checked={engine === "claude"} className={engine === "claude" ? "on" : ""} onClick={() => setEngine("claude")}>
                <span>Claude Code</span>
                <small>{tr`le moteur habituel`}</small>
              </button>
              )}
              {cliEngines.map((e) => (
                <button key={e.id} type="button" role="radio" aria-checked={engine === e.id} className={engine === e.id ? "on" : ""} disabled={!e.available} onClick={() => setEngine(e.id)}>
                  <span>{e.name}</span>
                  <small>{e.available ? tr`dans un terminal, quota ${isCli(e.id) ? CLI_COMPANY[e.id] : ""}` : e.reason || tr`indisponible`}</small>
                </button>
              ))}
              {hermesEngine && (
              <button
                type="button"
                role="radio"
                aria-checked={engine === "hermes"}
                className={engine === "hermes" ? "on" : ""}
                disabled={!hermesEngine.available}
                onClick={() => setEngine("hermes")}
              >
                <span>{hermesEngine.name || "Hermes · LM Studio"}</span>
                <small>{hermesEngine.available ? tr`modèle local, gratuit, hors limites Claude` : hermesEngine.reason || tr`indisponible`}</small>
              </button>
              )}
            </div>
            {cli && cliModels.length > 0 && (
              <>
                <h4 className="label">
                  <label htmlFor="cli-model">{tr`Modèle`}</label>
                </h4>
                <select id="cli-model" className="field" value={cliModel?.id ?? ""} onChange={(e) => setCliModel(e.target.value)}>
                  <option value="">{tr`Par défaut (réglage du ${hostName()})`}</option>
                  {cliModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                {cliEfforts.length > 0 && (
                  <>
                    <h4 className="label">Effort</h4>
                    <div className="segmented segmented-compact" role="radiogroup" aria-label="Effort">
                      {cliEfforts.map((x) => (
                        <button key={x} type="button" role="radio" aria-checked={cliEffort === x} className={cliEffort === x ? "on" : ""} onClick={() => setCliEffort(x)}>
                          <span>{EFFORT_LABEL[x]}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
            {hermes && (
              <>
                <h4 className="label">
                  <label htmlFor="hermes-model">{tr`Modèle`}</label>
                </h4>
                {models.length === 0 ? (
                  <p className="hint">{tr`Aucun modèle de chat dans LM Studio.`}</p>
                ) : (
                  <select id="hermes-model" className="field" value={model} onChange={(e) => setModel(e.target.value)}>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {modelLabel(m)}
                      </option>
                    ))}
                  </select>
                )}
                {(() => {
                  const m = models.find((x) => x.id === model);
                  if (!m) return null;
                  const text =
                    m.cache === "warm"
                      ? tr`Prêt : le modèle répondra vite.`
                      : m.cache === "warming"
                        ? tr`Préchauffage en cours sur le ${hostName()}… (tu peux déjà écrire la consigne)`
                        : m.loaded
                          ? tr`Chargé dans LM Studio ; la 1ʳᵉ réponse peut prendre 1 à 2 min.`
                          : tr`Pas encore chargé : la 1ʳᵉ réponse peut prendre 1 à 2 min.`;
                  return <p className="hint">{text}</p>;
                })()}
                {reasonings.length > 0 && (
                  <>
                    <h4 className="label">{tr`Réflexion`}</h4>
                    <div className="segmented segmented-compact" role="radiogroup" aria-label={tr`Réflexion`}>
                      {reasonings.map((r) => (
                        <button key={r} type="button" role="radio" aria-checked={reasoning === r} className={reasoning === r ? "on" : ""} onClick={() => setReasoning(r)}>
                          <span>{reasoningLabel(r)}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
          </>
        )}

        {!hermes && !cli && claudeModels.length > 0 && (
          <>
            <h4 className="label">
              <label htmlFor="claude-model">{tr`Modèle`}</label>
            </h4>
            <select id="claude-model" className="field" value={claudeModel} onChange={(e) => setClaudeModel(e.target.value === "default" ? "" : e.target.value)}>
              {!claudeModels.some((m) => m.id === "default") && <option value="">{tr`Par défaut (réglages Claude Code)`}</option>}
              {claudeModels.map((m) => (
                <option key={m.id} value={m.id === "default" ? "" : m.id}>
                  {m.name}
                  {m.description ? ` — ${m.description}` : ""}
                </option>
              ))}
            </select>
            {efforts.length > 0 && (
              <>
                <h4 className="label">Effort</h4>
                <div className="segmented segmented-compact" role="radiogroup" aria-label="Effort">
                  {efforts.map((e) => (
                    <button key={e} type="button" role="radio" aria-checked={effort === e} className={effort === e ? "on" : ""} onClick={() => setEffort(e)}>
                      <span>{EFFORT_LABEL[e]}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        <h4 className="label">Permissions</h4>
        <div className="segmented" role="radiogroup" aria-label={tr`Mode de permission`}>
          {modes.map((m) => (
            <button key={m.value} type="button" role="radio" aria-checked={mode === m.value} className={mode === m.value ? "on" : ""} onClick={() => setMode(m.value)}>
              <span>{m.label}</span>
              <small>{m.hint}</small>
            </button>
          ))}
        </div>

        {canTerminal && !hermes && !cli && (
          <>
            <h4 className="label">{tr`Où`}</h4>
            <div className="segmented" role="radiogroup" aria-label={tr`Où lancer l'agent`}>
              <button type="button" role="radio" aria-checked={!inTerminal} className={!inTerminal ? "on" : ""} onClick={() => setInTerminal(false)}>
                <span>{tr`Dans le hub`}</span>
                <small>{tr`texte en direct, rien ne s'ouvre sur le ${hostName()}`}</small>
              </button>
              <button type="button" role="radio" aria-checked={inTerminal} className={inTerminal ? "on" : ""} onClick={() => setInTerminal(true)}>
                <span>{tr`Dans un terminal`}</span>
                <small>{tr`vrai Claude Code, fenêtre ouverte sur le ${hostName()}`}</small>
              </button>
            </div>
          </>
        )}
        </div>
        )}

        <div className="page-actions">
          <button type="button" className="btn btn-primary btn-lg" disabled={!canLaunch} onClick={launch}>
            {busy === p.id ? tr`Lancement…` : tr`Lancer l'agent`}
          </button>
        </div>
        {extras}
      </div>
    );
  };

  const total = projects.length;

  return (
    <section className="page has-fixed-head">
      <header className="page-head fixed-head" ref={pageHeadRef}>
        <button type="button" className="icon-btn" aria-label={tr`Retour`} onClick={backToChat}>
          <Icon name="back" />
        </button>
        <h2 className="page-title">{tr`Projets`}</h2>
        {total > 0 && <span className="page-count">{total}</span>}
      </header>
      <div className="page-body page-wide">
        <div className="proj-search">
          <Icon name="search" size={18} />
          <input
            ref={searchRef}
            className="field"
            type="search"
            placeholder={tr`Chercher un projet (nom ou chemin)…`}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              // Entrée avec un seul résultat : l'ouvrir
              const rows = sections.flatMap((s) => s.rows);
              if (e.key === "Enter" && filter.trim() && rows.length === 1) toggle(rows[0].p);
            }}
            aria-label={tr`Chercher un projet`}
          />
        </div>
        {prompt && !project && <p className="hint">{tr`Texte dicté prêt : choisis le projet.`}</p>}
        {total === 0 && <p className="empty">{connected ? tr`Aucun projet trouvé sur le ${hostName()}.` : tr`Connexion au ${hostName()}…`}</p>}

        {sections.map((sec) => (
          <Fragment key={sec.title}>
            <h3 className="proj-section">{sec.title}</h3>
            <ul className="proj-list">
              {sec.rows.map((r) => {
                const on = r.p.id === projectId;
                return (
                  <li key={r.p.id} className={`proj-row${on ? " on" : ""}`}>
                    <div className="proj-line">
                      <button type="button" className={`project${on ? " on" : ""}`} aria-expanded={on} disabled={!r.p.exists} onClick={() => toggle(r.p)}>
                        <span className="project-name">{r.p.name}</span>
                        <span className="project-meta">{meta(r)}</span>
                      </button>
                      {canTerminal && (
                        <button
                          type="button"
                          className="btn btn-outline project-go"
                          disabled={!r.p.exists || !connected || !!busy}
                          aria-label={tr`Ouvrir ${quick === "claude" ? "Claude Code" : agentName(quick)} dans un terminal : ${r.p.name}`}
                          onClick={() => quickClaude(r.p)}
                        >
                          <Icon name="terminal" size={18} />
                          {busy === r.p.id ? tr`Ouverture…` : agentName(quick)}
                        </button>
                      )}
                    </div>
                    {on && detail(r.p)}
                  </li>
                );
              })}
            </ul>
          </Fragment>
        ))}
        {sections.length === 0 && total > 0 && <p className="empty">{tr`Aucun projet ne correspond.`}</p>}
      </div>
    </section>
  );
}
