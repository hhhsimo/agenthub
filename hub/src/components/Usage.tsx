// v0.9 : limites de l'abonnement Claude (comme /usage dans Claude Code).
import { useState } from "react";
import type { ClaudeUsage, UsageWindow } from "../api/types";
import { contractAtLeast } from "../api/types";
import { useHub } from "../store";
import { pct } from "../lib/format";
import { refreshUsage } from "../hub";
import { navigate } from "../router";
import { hostName } from "../lib/host";
import { locale, tr } from "../lib/i18n";

/** « dans 2 h 10 » si c'est bientôt, sinon « lun. 09:00 ». */
export function resetLabel(iso?: string, now = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!t) return "";
  const ms = t - now;
  if (ms <= 0) return tr`remise à zéro imminente`;
  const min = Math.round(ms / 60000);
  if (min < 60) return tr`remise à zéro dans ${min} min`;
  if (ms < 12 * 3600000) return tr`remise à zéro dans ${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}`;
  return tr`remise à zéro ${new Date(t).toLocaleString(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
}

const tone = (w: UsageWindow) => (w.severity === "critical" || w.percent >= 95 ? "crit" : w.severity === "warning" || w.percent >= 80 ? "warn" : "");

/** La limite à montrer en premier : celle qui s'applique, sinon la plus remplie. */
export function mainWindow(u: ClaudeUsage | undefined): UsageWindow | undefined {
  if (!u?.available || !u.windows.length) return undefined;
  return u.windows.find((w) => w.active) ?? [...u.windows].sort((a, b) => b.percent - a.percent)[0];
}

function Bar({ w }: { w: UsageWindow }) {
  return (
    <span className="usage-track" role="meter" aria-label={w.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(w.percent)}>
      <span className={`usage-fill ${tone(w)}`} style={{ width: `${Math.max(0, Math.min(100, w.percent))}%` }} />
    </span>
  );
}

/** Barre compacte sous l'état de connexion (liste des agents) : la limite qui compte en ce moment. Toucher → page Mac. */
export function UsageStrip() {
  const usage = useHub((s) => s.usage);
  const contract = useHub((s) => s.server?.contractVersion);
  const w = mainWindow(usage);
  if (!contractAtLeast(contract, 9) || !w) return null;
  return (
    <button type="button" className="usage-strip" onClick={() => navigate("/mac")} title={tr`Limites Claude`}>
      <span className="usage-strip-top">
        <span>Claude · {w.label}</span>
        <span className={`usage-pct ${tone(w)}`}>{pct(w.percent)}</span>
      </span>
      <Bar w={w} />
    </button>
  );
}

/** Section complète (page Mac) : toutes les limites, répartition, crédits en plus. */
export function UsageSection() {
  const usage = useHub((s) => s.usage);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    setBusy(true);
    await refreshUsage(true);
    setBusy(false);
  };
  const now = Date.now();
  return (
    <>
      <div className="section-head">
        <h3 className="section-title">{tr`Limites Claude${usage?.plan ? ` · ${usage.plan[0].toUpperCase()}${usage.plan.slice(1)}` : ""}`}</h3>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={refresh}>
          {busy ? tr`Lecture…` : tr`Actualiser`}
        </button>
      </div>
      {!usage && <p className="empty">{tr`Chargement…`}</p>}
      {usage && !usage.available && <p className="empty">{usage.error || tr`Limites inconnues (pas d'abonnement Claude sur ce ${hostName()} ?)`}</p>}
      {usage?.available && (
        <div className="usage-list">
          {usage.windows.map((w) => (
            <div key={w.kind} className={`usage-row${w.active ? " active" : ""}`}>
              <div className="usage-row-top">
                <span className="usage-label">
                  {w.label}
                  {w.active && <span className="usage-flag">{tr`en cours`}</span>}
                </span>
                <span className={`usage-pct ${tone(w)}`}>{pct(w.percent)}</span>
              </div>
              <Bar w={w} />
              {w.resetsAt && <span className="usage-reset">{resetLabel(w.resetsAt, now)}</span>}
              {w.projectedFullAt && (
                <span className="usage-reset tone-warn">
                  {tr`À ce rythme, pleine vers ${new Date(w.projectedFullAt).toLocaleString(locale, { weekday: Date.parse(w.projectedFullAt) - now > 20 * 3600e3 ? "short" : undefined, hour: "2-digit", minute: "2-digit" })}`}
                </span>
              )}
            </div>
          ))}
          {!!usage.breakdown?.length && (
            <p className="hint">
              {tr`Cette semaine : ${usage.breakdown.map((b) => `${b.label} ${pct(b.percent)}`).join(" · ")}`}
            </p>
          )}
          {usage.extraUsage?.enabled && (
            <p className="hint">
              {tr`Usage en plus activé${usage.extraUsage.usedCredits !== undefined
                ? ` : ${usage.extraUsage.usedCredits}${usage.extraUsage.monthlyLimit !== undefined ? ` / ${usage.extraUsage.monthlyLimit}` : ""} ${usage.extraUsage.currency ?? ""}`
                : ""}`}
            </p>
          )}
          <p className="hint">{tr`Lu ${new Date(usage.fetchedAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}`}</p>
        </div>
      )}
    </>
  );
}
