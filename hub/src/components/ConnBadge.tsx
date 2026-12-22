import { useHub } from "../store";
import { navigate } from "../router";
import { hostName, hostTitle } from "../lib/host";
import { tr } from "../lib/i18n";

export function ConnBadge({ count }: { count: number }) {
  const conn = useHub((s) => s.conn);
  const label =
    conn === "connected"
      ? tr`${hostTitle()} connecté · ${count} agent${count > 1 ? "s" : ""} actif${count > 1 ? "s" : ""}`
      : conn === "connecting"
        ? tr`Connexion au ${hostName()}…`
        : conn === "unconfigured"
          ? tr`${hostTitle()} non configuré`
          : tr`${hostTitle()} déconnecté · nouvelle tentative…`;
  return (
    <button type="button" className={`conn conn-${conn}`} onClick={() => conn !== "connected" && navigate("/settings")} aria-live="polite">
      <span className="conn-dot" />
      {label}
    </button>
  );
}
