import { useEffect } from "react";
import { useHub } from "./store";
import { rememberSession, useRoute } from "./router";
import { Sidebar } from "./components/Sidebar";
import { Conversation } from "./components/Conversation";
import { Launcher } from "./components/Launcher";
import { MacScreen } from "./components/MacScreen";
import { SettingsScreen } from "./components/SettingsScreen";
import { AttentionBanner } from "./components/AttentionBanner";
import { isConfigured } from "./settings";
import { VoiceSheet } from "./components/VoiceSheet";
import { PhoneTabs } from "./components/PhoneTabs";
import { Wordmark } from "./components/Wordmark";
import { ImageViewer } from "./components/MessageImages";
import { tr } from "./lib/i18n";

function Toasts() {
  const toasts = useHub((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.tone}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function App() {
  const route = useRoute();
  const settings = useHub((s) => s.settings);
  const configured = isConfigured(settings);
  useHub((s) => s.server?.platform); // les textes nomment la machine (« Mac », « PC ») : tout redessiner quand on l'apprend

  useEffect(() => {
    if (route.name === "session") rememberSession(route.id);
  }, [route]);

  const selectedId = route.name === "session" ? route.id : undefined;
  const effective = !configured ? { name: "settings" as const } : route;
  // Sur écran étroit : on montre soit la liste, soit le contenu
  const view = effective.name === "home" ? "list" : "content";

  return (
    <div className="app" data-view={view}>
      <Sidebar selectedId={selectedId} />
      <main className="main">
        {effective.name === "session" && <Conversation id={effective.id} />}
        {effective.name === "new" && <Launcher initialProjectId={effective.projectId} />}
        {effective.name === "mac" && <MacScreen />}
        {effective.name === "settings" && <SettingsScreen />}
        {(effective.name === "new" || effective.name === "mac" || effective.name === "settings") && (
          <PhoneTabs current={effective.name === "new" ? "projects" : effective.name} />
        )}
        {effective.name === "home" && (
          <section className="conversation">
            <AttentionBanner />
            <div className="placeholder">
              <Wordmark />
              <p>{tr`Choisis un agent à gauche pour suivre sa conversation.`}</p>
            </div>
          </section>
        )}
      </main>
      <VoiceSheet />
      <ImageViewer />
      <Toasts />
    </div>
  );
}
