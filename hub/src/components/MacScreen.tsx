import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, screenApi, ApiError } from "../api/client";
import { contractAtLeast, type Display, type MacApp, type ScreenWindow, type SystemInfo } from "../api/types";
import { useHub } from "../store";
import { pct } from "../lib/format";
import { backToChat } from "../router";
import { openMac, openOnMac, remoteDesktopUrl } from "../lib/system";
import { Icon } from "./Icon";
import { useFixedHead } from "../lib/fixedHead";
import { ZoomPan } from "./ZoomPan";
import { UsageSection } from "./Usage";
import { LocalModelsSection } from "./LocalModels";
import { refreshLocalModels } from "../hub";
import { hostName, hostTitle, isWindowsHost } from "../lib/host";
import { lang, tr } from "../lib/i18n";

const GB = 1024 ** 3;

function usePageVisible() {
  const [v, setV] = useState(document.visibilityState === "visible");
  useEffect(() => {
    const on = () => setV(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return v;
}

function useConn() {
  const baseUrl = useHub((s) => s.settings.baseUrl);
  const token = useHub((s) => s.settings.token);
  return useMemo(() => ({ baseUrl, token }), [baseUrl, token]);
}

function uptime(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? tr`${d} j ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

/** Tuile de chiffre + barre de niveau. Ambre au-delà de 85 %, toujours avec un libellé. */
function Meter({ label, value, sub }: { label: string; value: number | null; sub: string }) {
  const high = value !== null && value >= 85;
  return (
    <div className="meter">
      <div className="meter-top">
        <span className="meter-label">{label}</span>
        {high && <span className="meter-flag">{tr`élevé`}</span>}
      </div>
      <span className="meter-value">{value === null ? "—" : pct(value)}</span>
      <span className="meter-track" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value ?? undefined}>
        <span className={`meter-fill${high ? " high" : ""}`} style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }} />
      </span>
      <span className="meter-sub">{sub}</span>
    </div>
  );
}

function SystemSection({ info, error }: { info: SystemInfo | null; error: string | null }) {
  const projects = useHub((s) => s.projects);
  const projectName = (id?: string | null) => (id ? projects.find((p) => p.id === id)?.name ?? id : null);
  if (error && !info) return <p className="empty">{error}</p>;
  if (!info) return <p className="empty">{tr`Chargement…`}</p>;
  return (
    <>
      <div className="meters">
        <Meter label="CPU" value={info.cpu.usagePercent} sub={tr`${info.cpu.model} · ${info.cpu.cores} cœurs${isWindowsHost() ? "" : tr` · charge ${info.cpu.loadAvg[0].toFixed(1)}`}`} />
        <Meter
          label={tr`Mémoire`}
          value={info.memory.usagePercent}
          sub={tr`${(info.memory.usedBytes / GB).toFixed(1)} / ${(info.memory.totalBytes / GB).toFixed(0)} Go`}
        />
        <Meter label="GPU" value={info.gpu.usagePercent} sub={info.gpu.usagePercent === null ? tr`${info.gpu.name} · non mesurable` : info.gpu.name} />
      </div>

      <h3 className="section-title">{tr`Ports de dev`}</h3>
      {info.ports.length === 0 && <p className="empty">{tr`Aucun serveur de dev en écoute.`}</p>}
      <div className="ports">
        {info.ports.map((p) => (
          <div key={`${p.port}-${p.pid}`} className="port">
            <span className="port-num">:{p.port}</span>
            <span className="port-body">
              <span className="port-title">
                {p.process}
                {projectName(p.projectId) ? ` · ${projectName(p.projectId)}` : ""}
              </span>
              <span className="port-sub">{p.command ?? p.cwd ?? p.address}</span>
            </span>
            <span className="port-actions">
              <button type="button" className="btn btn-outline" onClick={() => openOnMac({ url: p.url ?? `http://localhost:${p.port}` }, tr`Ouvert sur le ${hostName()} : :${p.port}`)}>
                {tr`Sur le ${hostName()}`}
              </button>
              {p.url && (
                <a className="btn btn-outline" href={p.url} target="_blank" rel="noreferrer">
                  {tr`Ici`}
                </a>
              )}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

type Target = { display?: number; window?: number };

function ScreenSection() {
  const conn = useConn();
  const visible = usePageVisible();
  const [displays, setDisplays] = useState<Display[]>([]);
  const [windows, setWindows] = useState<ScreenWindow[]>([]);
  const [target, setTarget] = useState<Target>({});
  const [img, setImg] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [bare, setBare] = useState(false);
  const imgRef = useRef<string | null>(null);

  const loadLists = useCallback(async () => {
    try {
      const [d, w] = await Promise.all([screenApi.displays(conn), screenApi.windows(conn)]);
      setDisplays(d.displays);
      setWindows(w.windows);
      setTarget((t) => (t.display === undefined && t.window === undefined && d.displays[0] ? { display: d.displays[0].id } : t));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [conn]);

  const shoot = useCallback(async () => {
    if (target.display === undefined && target.window === undefined) return;
    setLoading(true);
    try {
      // largeur réelle de l'écran × densité ; téléphone : 1200 px max (données mobiles, décodage rapide).
      // Plein écran : pleine définition (jusqu'à 3000 px) pour pouvoir zoomer et lire le texte.
      const cap = window.matchMedia?.("(max-width: 599px)").matches ? 1200 : 2400;
      const w = zoom ? 3000 : Math.min(cap, Math.round(window.innerWidth * (window.devicePixelRatio || 1)));
      const blob = await screenApi.shot(conn, target, w, zoom ? 80 : 70);
      const url = URL.createObjectURL(blob);
      if (imgRef.current) URL.revokeObjectURL(imgRef.current);
      imgRef.current = url;
      setImg(url);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.code === "permission_required")
        setError(e.message);
      else if (e instanceof ApiError && e.status === 404 && target.window !== undefined) {
        setError(tr`Cette fenêtre n'existe plus.`);
        setLive(false);
        void loadLists();
      } else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [conn, target, loadLists, zoom]);

  useEffect(() => {
    void loadLists();
  }, [loadLists]);
  useEffect(() => {
    void shoot();
  }, [shoot]);
  // aperçu « live » : toutes les 2 s, seulement si la page est visible
  useEffect(() => {
    if (!live || !visible) return;
    const t = window.setInterval(() => void shoot(), 2000);
    return () => window.clearInterval(t);
  }, [live, visible, shoot]);
  useEffect(() => () => void (imgRef.current && URL.revokeObjectURL(imgRef.current)), []);

  const winLabel = (w: ScreenWindow) => (w.title ? `${w.app} — ${w.title}` : w.app);

  return (
    <>
      <div className="screen-bar">
        {displays.map((d) => (
          <button key={d.id} type="button" className={`chip${target.display === d.id ? " chip-on" : ""}`} onClick={() => setTarget({ display: d.id })}>
            {d.main ? tr`Écran principal` : d.name}
          </button>
        ))}
        <label className="sr-only" htmlFor="win-pick">
          {tr`Fenêtre`}
        </label>
        <select
          id="win-pick"
          className="field select"
          value={target.window ?? ""}
          onFocus={() => void loadLists()}
          onChange={(e) => (e.target.value ? setTarget({ window: Number(e.target.value) }) : displays[0] && setTarget({ display: displays[0].id }))}
        >
          <option value="">{tr`Une fenêtre…`}</option>
          {windows.map((w) => (
            <option key={w.id} value={w.id}>
              {winLabel(w)}
            </option>
          ))}
        </select>
        <span className="grow" />
        <label className="switch">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
          <span>{tr`Direct (2 s)`}</span>
        </label>
        <button type="button" className="icon-btn" aria-label={tr`Rafraîchir la capture`} onClick={() => void shoot()} disabled={loading}>
          {loading ? <span className="spinner" /> : <Icon name="refresh" />}
        </button>
      </div>
      {error && <p className="error-box">{error}</p>}
      {img && (
        <button type="button" className="shot" onClick={() => setZoom(true)} aria-label={tr`Voir l'écran en plein écran`}>
          <img src={img} alt={tr`Capture de l'écran du ${hostName()}`} />
          <span className="shot-expand" aria-hidden="true">
            <Icon name="expand" size={18} />
          </span>
        </button>
      )}
      {zoom && img && (
        <div className={`shot-zoom${bare ? " bare" : ""}`} role="dialog" aria-modal="true" aria-label={tr`Écran du ${hostName()} en plein écran`}>
          <div className="shot-zoom-bar">
            <button type="button" className="icon-btn" aria-label={tr`Fermer`} onClick={() => setZoom(false)}>
              <Icon name="close" />
            </button>
            <span className="viewer-name">{tr`Pincer pour zoomer · double-toucher`}</span>
            <label className="switch">
              <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
              <span>{tr`Direct`}</span>
            </label>
            <button type="button" className="icon-btn" aria-label={tr`Rafraîchir la capture`} onClick={() => void shoot()} disabled={loading}>
              {loading ? <span className="spinner" /> : <Icon name="refresh" />}
            </button>
          </div>
          <div className="shot-zoom-stage">
            {/* même cible = le zoom reste quand la capture se rafraîchit (Direct) */}
            <ZoomPan resetKey={`${target.display}-${target.window}`} onTap={() => setBare((b) => !b)}>
              <img src={img} alt={tr`Écran du ${hostName()} en grand`} draggable={false} />
            </ZoomPan>
          </div>
        </div>
      )}
    </>
  );
}

function AppsSection() {
  const conn = useConn();
  const [apps, setApps] = useState<MacApp[] | null>(null);
  const [q, setQ] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    screenApi
      .apps(conn)
      .then((r) => setApps(r.apps))
      .catch((e) => setError((e as Error).message));
  }, [conn]);

  const shown = useMemo(() => {
    const f = q.trim().toLowerCase();
    return (apps ?? [])
      .filter((a) => !f || a.name.toLowerCase().includes(f))
      .sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name, lang))
      .slice(0, f ? 60 : 24);
  }, [apps, q]);

  const openUrl = async () => {
    let u = url.trim();
    if (!u) return;
    if (!/^https?:\/\//i.test(u)) u = "https://" + u;
    if (await openOnMac({ url: u }, tr`Page ouverte sur le ${hostName()}`)) setUrl("");
  };

  return (
    <>
      <form
        className="composer-row"
        onSubmit={(e) => {
          e.preventDefault();
          void openUrl();
        }}
      >
        <label className="sr-only" htmlFor="open-url">
          {tr`Adresse web à ouvrir sur le ${hostName()}`}
        </label>
        <input id="open-url" className="field" inputMode="url" placeholder={tr`Ouvrir une adresse web sur le ${hostName()}…`} value={url} onChange={(e) => setUrl(e.target.value)} />
        <button type="submit" className="btn btn-outline" disabled={!url.trim()}>
          {tr`Ouvrir`}
        </button>
      </form>
      <input className="field" type="search" placeholder={tr`Chercher une appli…`} value={q} onChange={(e) => setQ(e.target.value)} aria-label={tr`Chercher une appli`} />
      {error && <p className="empty">{error}</p>}
      {!apps && !error && <p className="empty">{tr`Chargement des applis…`}</p>}
      <div className="mac-apps">
        {shown.map((a) => (
          <button key={a.path} type="button" className="mac-app" onClick={() => openOnMac({ app: a.path }, tr`${a.name} ouvert sur le ${hostName()}`)}>
            {a.running && <span className="mac-app-dot" aria-label={tr`ouverte`} />}
            <span className="mac-app-name">{a.name}</span>
          </button>
        ))}
      </div>
    </>
  );
}

/** Écran « Mac » : système (CPU/RAM/GPU, ports) + écran, applis, ouvrir (contrat v0.4). */
export function MacScreen() {
  const pageHeadRef = useFixedHead<HTMLElement>();
  const conn = useConn();
  const status = useHub((s) => s.conn);
  const server = useHub((s) => s.server);
  const visible = usePageVisible();
  const v4 = contractAtLeast(server?.contractVersion, 4);
  const v9 = contractAtLeast(server?.contractVersion, 9);
  const v11 = contractAtLeast(server?.contractVersion, 11);
  const hasScreen = server?.features?.screen !== false;
  useEffect(() => {
    if (v11 && status === "connected") void refreshLocalModels();
  }, [v11, status]);
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (status !== "connected" || !visible) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api.system(conn);
        if (!stop) {
          setInfo(r);
          setError(null);
        }
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    void tick();
    const t = window.setInterval(tick, 3000);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [conn, status, visible]);

  return (
    <section className="page has-fixed-head">
      <header className="page-head fixed-head" ref={pageHeadRef}>
        <button type="button" className="icon-btn" aria-label={tr`Retour`} onClick={backToChat}>
          <Icon name="back" />
        </button>
        <div className="conv-title-block">
          <h2 className="page-title">{info?.hostname ?? hostTitle()}</h2>
          {info && <span className="conv-meta">{tr`allumé depuis ${uptime(info.uptimeSec)}`}</span>}
        </div>
        <button type="button" className="btn btn-outline" onClick={openMac} title={remoteDesktopUrl()}>
          <Icon name="monitor" size={18} />
          <span className="btn-label">{tr`Bureau à distance`}</span>
        </button>
      </header>
      <div className="page-body page-wide">
        {status !== "connected" ? (
          <p className="empty">{tr`${hostTitle()} déconnecté.`}</p>
        ) : (
          <>
            {v9 && <UsageSection />}
            <SystemSection info={info} error={error} />
            {v11 && <LocalModelsSection />}
            {hasScreen && (
              <>
                <h3 className="section-title">{tr`Écran`}</h3>
                {v4 ? <ScreenSection /> : <p className="hint">{tr`Le serveur du ${hostName()} doit être en contrat v0.4 pour voir l'écran.`}</p>}
                <h3 className="section-title">{tr`Ouvrir sur le ${hostName()}`}</h3>
                {v4 ? <AppsSection /> : <p className="hint">{tr`Le serveur du ${hostName()} doit être en contrat v0.4.`}</p>}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
