import { navigate } from "../router";
import { useHub } from "../store";
import { needsYou } from "../lib/activity";
import { Icon } from "./Icon";
import { VoiceButton } from "./VoiceButton";
import { hostTitle } from "../lib/host";
import { tr } from "../lib/i18n";

/**
 * Téléphone : une seule barre d'onglets en bas des écrans principaux (Agents, Projets, Mac, Réglages),
 * micro au centre (maintenir pour parler). CSS : visible < 600 px seulement.
 */
export function PhoneTabs({ current }: { current: "agents" | "projects" | "mac" | "settings" }) {
  const waiting = useHub((s) => Object.values(s.sessions).filter((x) => x.status !== "done" && needsYou(x)).length);
  const tab = (key: typeof current, label: string, icon: Parameters<typeof Icon>[0]["name"], go: () => void, badge = 0) => (
    <button type="button" className={`tab${current === key ? " on" : ""}`} aria-current={current === key ? "page" : undefined} onClick={go}>
      <span className="tab-icon">
        <Icon name={icon} size={22} />
        {badge > 0 && <span className="tab-badge">{badge}</span>}
      </span>
      {label}
    </button>
  );
  return (
    <nav className="phone-tabs" aria-label="Sections">
      {tab("agents", "Agents", "reply", () => navigate("/"), waiting)}
      {tab("projects", tr`Projets`, "list", () => navigate("/new"))}
      <div className="tab tab-mic">
        <VoiceButton variant="tab" />
      </div>
      {tab("mac", hostTitle(), "monitor", () => navigate("/mac"))}
      {tab("settings", tr`Réglages`, "settings", () => navigate("/settings"))}
    </nav>
  );
}
