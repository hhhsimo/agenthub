import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { refreshNow, start } from "./hub";
import { store } from "./store";
import { unlockAudio } from "./lib/alert";
import { startAutoUpdate } from "./lib/update";
import { listenNotificationClicks } from "./lib/push";
import { trackViewport } from "./lib/viewport";
import { lockAppGestures } from "./lib/appLock";
import "./styles.css";

trackViewport();
lockAppGestures(refreshNow);
unlockAudio();
start();
startAutoUpdate();
listenNotificationClicks();
if (import.meta.env.DEV) (window as unknown as { __hub: typeof store }).__hub = store;

// Raccourcis clavier (PC portable) : Alt+↑ / Alt+↓ pour passer d'un agent à l'autre
window.addEventListener("keydown", (e) => {
  if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
  const rows = [...document.querySelectorAll<HTMLButtonElement>(".agent-row")];
  if (!rows.length) return;
  const i = rows.findIndex((r) => r.classList.contains("selected"));
  const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
  rows[next]?.click();
  e.preventDefault();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
