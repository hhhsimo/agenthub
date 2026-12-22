import { useHub } from "../store";
import { navigate } from "../router";
import { Icon } from "./Icon";
import { tr } from "../lib/i18n";

/** Bandeau bien visible quand un AUTRE agent attend une validation. */
export function AttentionBanner({ currentId }: { currentId?: string }) {
  const sessions = useHub((s) => s.sessions);
  const others = Object.values(sessions).filter(
    (s) => s.id !== currentId && (s.status === "waiting_permission" || s.pendingRequests.some((r) => r.kind === "permission")),
  );
  if (others.length === 0) return null;
  const first = others.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
  const req = first.pendingRequests[0];
  return (
    <button type="button" className="banner" onClick={() => navigate(`/s/${first.id}`)}>
      <Icon name="permission" size={20} />
      <span className="banner-text">
        <strong>{first.title}</strong>{" "}{tr`attend ta validation${req ? ` · ${req.title}` : ""}${others.length > 1 ? tr` (+${others.length - 1} autre${others.length > 2 ? "s" : ""})` : ""}`}
      </span>
      <span className="banner-cta">{tr`Voir`}</span>
    </button>
  );
}
