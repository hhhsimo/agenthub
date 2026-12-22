// v0.11 : modèles LM Studio — ce qui occupe la RAM du Mac, éjecter / charger à l'avance.
import { useState } from "react";
import type { LocalModel } from "../api/types";
import { useHub } from "../store";
import { loadLocalModel, refreshLocalModels, unloadLocalModel } from "../hub";
import { Icon } from "./Icon";
import { hostName } from "../lib/host";
import { tr } from "../lib/i18n";

const GB = 1024 ** 3;
const gb = (b: number) => tr`${(b / GB).toFixed(b >= 10 * GB ? 0 : 1)} Go`;

const k = (n: number) => `${Math.round(n / 1024)}k`;
// v0.13 : taille du contexte au chargement (« max » = celui du modèle, le Mac descend s'il manque de mémoire)
const CTX_CHOICES: { value: number; label: string }[] = [
  { value: 0, label: "Maximum" },
  { value: 131072, label: "128k" },
  { value: 65536, label: "64k (minimum Hermes)" },
  { value: 32768, label: "32k" },
];

function meta(m: LocalModel): string {
  const ctx = m.instances[0]?.contextLength;
  return [gb(m.sizeBytes), m.params, m.quantization, ctx ? tr`contexte ${k(ctx)}` : m.maxContextLength ? tr`jusqu'à ${k(m.maxContextLength)}` : null, m.type === "vlm" ? "vision" : m.type === "embedding" ? "embeddings" : null]
    .filter(Boolean)
    .join(" · ");
}

export function LocalModelsSection() {
  const st = useHub((s) => s.localModels);
  const [busy, setBusy] = useState<string | null>(null); // id du modèle en cours d'éjection / de chargement
  const [showLoad, setShowLoad] = useState(false);
  const [ctxChoice, setCtxChoice] = useState(0);

  if (!st) return null;
  const loaded = st.models.filter((m) => m.loaded);
  const available = st.models.filter((m) => !m.loaded && m.type !== "embedding");
  const total = st.memory.totalBytes || 1;
  const usedPct = Math.min(100, (100 * st.memory.usedBytes) / total);
  const modelsPct = Math.min(usedPct, (100 * st.loadedBytes) / total);

  const eject = async (m: LocalModel) => {
    if (m.activeSessions > 0 && !confirm(tr`${m.name} sert à ${m.activeSessions} session${m.activeSessions > 1 ? "s" : ""} Hermes. L'éjecter quand même ? (rechargé, lentement, au prochain message)`))
      return;
    setBusy(m.id);
    let r = await unloadLocalModel(m.id);
    if (r === "busy" && confirm(tr`${m.name} est en train de travailler. Forcer l'éjection ? Le tour en cours échouera.`)) r = await unloadLocalModel(m.id, true);
    setBusy(null);
  };
  const load = async (m: LocalModel) => {
    setBusy(m.id);
    const ok = await loadLocalModel(m.id, ctxChoice && m.maxContextLength ? Math.min(ctxChoice, m.maxContextLength) : ctxChoice || undefined);
    setBusy(null);
    if (ok) setShowLoad(false);
  };

  return (
    <>
      <div className="section-head">
        <h3 className="section-title">{tr`Modèles locaux (LM Studio)`}</h3>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refreshLocalModels()}>
          {tr`Actualiser`}
        </button>
      </div>
      {!st.running ? (
        <p className="empty">{st.reason || tr`LM Studio n'est pas lancé sur le ${hostName()}.`}</p>
      ) : (
        <div className="lm">
          <div className="lm-ram">
            <div className="lm-ram-top">
              <span>{tr`Mémoire du ${hostName()}`}</span>
              <span className="lm-ram-val">
                {gb(st.memory.usedBytes)} / {gb(st.memory.totalBytes)}
              </span>
            </div>
            <span className="lm-ram-track" role="meter" aria-label={tr`Mémoire utilisée`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(usedPct)}>
              <span className="lm-ram-other" style={{ width: `${usedPct}%` }} />
              <span className="lm-ram-models" style={{ width: `${modelsPct}%` }} />
            </span>
            <span className="lm-ram-legend">
              <i className="dot models" />{" "}{tr`modèles chargés ${gb(st.loadedBytes)}`}
              <i className="dot other" />{" "}{tr`reste du ${hostName()}`}
            </span>
          </div>

          {loaded.length === 0 ? (
            <p className="hint">{tr`Aucun modèle chargé : la RAM est libre.`}</p>
          ) : (
            <ul className="lm-list">
              {loaded.map((m) => (
                <li key={m.id} className="lm-row">
                  <div className="lm-row-body">
                    <span className="lm-name">{m.name}</span>
                    <span className="lm-meta">
                      {meta(m)}
                      {m.activeSessions > 0 ? ` · ${m.activeSessions} session${m.activeSessions > 1 ? "s" : ""}` : ""}
                      {m.busy ? tr` · en cours d'utilisation` : ""}
                    </span>
                  </div>
                  <button type="button" className="btn btn-outline btn-sm lm-eject" disabled={!!busy} onClick={() => eject(m)}>
                    {busy === m.id ? <span className="spinner spinner-sm" /> : <Icon name="close" size={16} />}
                    {tr`Éjecter`}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {available.length > 0 && (
            <>
              <button type="button" className="opts-toggle" aria-expanded={showLoad} onClick={() => setShowLoad((v) => !v)}>
                <span className="opts-toggle-label">{tr`Charger un modèle`}</span>
                <span className="opts-toggle-sum">{tr`${available.length} disponible${available.length > 1 ? "s" : ""}`}</span>
                <Icon name="chevron" size={16} className={showLoad ? "rot180" : ""} />
              </button>
              {showLoad && (
                <label className="lm-ctx">
                  <span>{tr`Contexte`}</span>
                  <select className="field" value={ctxChoice} disabled={!!busy} onChange={(e) => setCtxChoice(Number(e.target.value))}>
                    {CTX_CHOICES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {showLoad && (
                <ul className="lm-list">
                  {available.map((m) => (
                    <li key={m.id} className="lm-row">
                      <div className="lm-row-body">
                        <span className="lm-name">{m.name}</span>
                        <span className="lm-meta">{meta(m)}</span>
                      </div>
                      <button type="button" className="btn btn-outline btn-sm" disabled={!!busy} onClick={() => load(m)}>
                        {busy === m.id ? (
                          <>
                            <span className="spinner spinner-sm" />{" "}{tr`Chargement…`}
                          </>
                        ) : (
                          tr`Charger`
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {busy && available.some((m) => m.id === busy) && <p className="hint">{tr`Chargement en cours : 10 s à 2 min selon la taille du modèle.`}</p>}
            </>
          )}
        </div>
      )}
    </>
  );
}
