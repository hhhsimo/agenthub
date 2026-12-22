import type { Session } from "../api/types";
import { store } from "../store";
import { isPushActive } from "./push";
import { tr } from "./i18n";

let ctx: AudioContext | null = null;

/** Petit son en deux notes, sans fichier audio. */
export function chime(kind: "permission" | "input") {
  try {
    ctx ??= new AudioContext();
    const t = ctx.currentTime;
    const notes = kind === "permission" ? [880, 660] : [660, 880];
    notes.forEach((f, i) => {
      const o = ctx!.createOscillator();
      const g = ctx!.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.16);
      g.gain.exponentialRampToValueAtTime(0.25, t + i * 0.16 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.16 + 0.22);
      o.connect(g).connect(ctx!.destination);
      o.start(t + i * 0.16);
      o.stop(t + i * 0.16 + 0.25);
    });
  } catch {
    // audio indisponible
  }
}

/** Le navigateur bloque l'audio tant qu'on n'a pas touché la page : on le débloque au premier geste. */
export function unlockAudio() {
  const unlock = () => {
    try {
      ctx ??= new AudioContext();
      void ctx.resume();
    } catch {
      // ignore
    }
  };
  window.addEventListener("pointerdown", unlock, { once: true });
  window.addEventListener("keydown", unlock, { once: true });
}

export function notifyAttention(s: Session, why: "permission" | "question" | "input", title?: string) {
  const { settings } = store.get();
  if (settings.sound && why !== "input") chime("permission");
  if (settings.sound && why === "input") chime("input");
  if (document.visibilityState === "visible") return;
  if (isPushActive()) return; // le Mac envoie déjà la notification push à cet appareil (v0.8)
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const body =
    why === "permission" ? title ?? tr`Attend ta validation` : why === "question" ? tr`Te pose une question` : tr`Attend ta réponse`;
  try {
    new Notification(s.title, { body, tag: s.id });
  } catch {
    // ignore
  }
}
