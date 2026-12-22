import type { KeyboardEvent, PointerEvent } from "react";
import { startVoice, stopVoice } from "../voice";
import { useHub } from "../store";
import { Icon } from "./Icon";
import { tr } from "../lib/i18n";

/** Maintenir pour parler (doigt, souris, ou Espace / Entrée au clavier). */
export function VoiceButton({
  target,
  variant = "big",
  forceBrowser = false,
  label = tr`Maintenir pour parler`,
}: {
  target?: string;
  variant?: "big" | "icon" | "tab";
  forceBrowser?: boolean;
  label?: string;
}) {
  const phase = useHub((s) => s.voice.phase);
  const recording = phase === "recording";

  const down = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    // sur la fenêtre aussi : si le bouton est redessiné pendant l'appui, il ne reçoit pas le relâchement et l'enregistrement continuerait
    window.addEventListener("pointerup", up, { once: true });
    window.addEventListener("pointercancel", up, { once: true });
    void startVoice(target, forceBrowser);
  };
  const up = () => {
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    stopVoice();
  };
  const keyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      void startVoice(target, forceBrowser);
    }
  };
  const keyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      stopVoice();
    }
  };

  return (
    <button
      type="button"
      className={`voice-btn voice-${variant}${recording ? " recording" : ""}`}
      aria-label={label}
      title={label}
      onPointerDown={down}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      onKeyDown={keyDown}
      onKeyUp={keyUp}
      onContextMenu={(e) => e.preventDefault()}
      disabled={phase === "transcribing"}
    >
      <span className="voice-icon">
        <Icon name="mic" size={variant === "icon" ? 22 : 24} />
      </span>
      {variant === "big" && <span className="voice-label">{recording ? tr`Relâche pour terminer` : label}</span>}
    </button>
  );
}
