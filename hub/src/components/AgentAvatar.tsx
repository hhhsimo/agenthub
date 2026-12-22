import type { Activity } from "../lib/activity";
import { Icon } from "./Icon";

/** Petite icône ronde : ce que fait l'agent. Anneau qui tourne = il travaille. */
export function AgentAvatar({ a, size = 44 }: { a: Activity; size?: number }) {
  return (
    <span className={`avatar tone-${a.tone}`} style={{ width: size, height: size }} title={a.label}>
      <Icon name={a.icon} size={Math.round(size * 0.45)} />
      {a.busy && <span className="avatar-ring" />}
    </span>
  );
}
