import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import type { TerminalScreen } from "../api/types";
import { store, toast, useHub } from "../store";
import { tr } from "../lib/i18n";

// Touches utiles pour répondre aux menus de Claude Code dans le terminal (noms tmux, CONTRACT v0.7).
const KEYS: { label: string; keys: string[]; wide?: boolean }[] = [
  { label: "↑", keys: ["Up"] },
  { label: "↓", keys: ["Down"] },
  { label: "←", keys: ["Left"] },
  { label: "→", keys: ["Right"] },
  { label: tr`Entrée`, keys: ["Enter"], wide: true },
  { label: tr`Échap`, keys: ["Escape"], wide: true },
  { label: "Tab", keys: ["Tab"] },
  { label: "Maj+Tab", keys: ["BTab"], wide: true },
  { label: "1", keys: ["1"] },
  { label: "2", keys: ["2"] },
  { label: "3", keys: ["3"] },
  { label: "Ctrl+C", keys: ["C-c"], wide: true },
];

/** Écran texte du terminal tmux, rafraîchi chaque seconde tant qu'il est affiché, + barre de touches. */
export function TerminalView({ sessionId }: { sessionId: string }) {
  const conn = useHub((s) => s.conn);
  const [screen, setScreen] = useState<TerminalScreen | null>(null);
  const [error, setError] = useState<string | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true); // rester collé en bas tant que l'utilisateur ne remonte pas

  useEffect(() => {
    if (conn !== "connected") return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      if (stop) return;
      if (document.visibilityState === "visible") {
        try {
          const { baseUrl, token } = store.get().settings;
          const s = await api.screen({ baseUrl, token }, sessionId, 300);
          if (!stop) {
            setScreen(s);
            setError(null);
          }
        } catch (e) {
          if (!stop) setError(e instanceof ApiError ? e.message : tr`Terminal indisponible`);
        }
      }
      if (!stop) timer = window.setTimeout(tick, 1000);
    };
    void tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, conn]);

  useLayoutEffect(() => {
    const el = preRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [screen?.text]);

  const press = async (keys: string[]) => {
    try {
      const { baseUrl, token } = store.get().settings;
      await api.keys({ baseUrl, token }, sessionId, keys);
      stick.current = true;
    } catch (e) {
      toast(tr`Touche non envoyée : ${e instanceof ApiError ? e.message : String(e)}`, "error");
    }
  };

  return (
    <div className="term">
      <pre
        ref={preRef}
        className="term-screen"
        aria-label={tr`Écran du terminal`}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {screen ? screen.text.replace(/\s+$/, "") : error ? "" : tr`Connexion au terminal…`}
      </pre>
      {error && <p className="term-error">{error}</p>}
      <div className="term-keys" role="toolbar" aria-label={tr`Touches du terminal`}>
        {KEYS.map((k) => (
          <button key={k.label} type="button" className={`term-key${k.wide ? " wide" : ""}`} disabled={conn !== "connected"} onClick={() => press(k.keys)}>
            {k.label}
          </button>
        ))}
      </div>
    </div>
  );
}
