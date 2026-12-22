// Téléphone : glisser depuis le bord gauche pour revenir (iOS coupe ce geste dans les apps installées sur l'écran d'accueil).
import { isPhone } from "./viewport";

const EDGE = 28; // px depuis le bord gauche où le geste peut commencer
const TRIGGER = 0.3; // fraction de la largeur à dépasser (ou un geste rapide)

/** Active le geste sur `el` ; `onBack` est appelé quand le geste est validé. Renvoie la fonction de nettoyage. */
export function edgeSwipeBack(el: HTMLElement, onBack: () => void): () => void {
  let x0 = 0;
  let y0 = 0;
  let t0 = 0;
  let dx = 0;
  let active = false;
  let decided = false;

  const set = (x: number, animate: boolean) => {
    el.style.transition = animate ? "transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)" : "none";
    el.style.transform = x ? `translate3d(${x}px, 0, 0)` : "";
  };

  const start = (e: TouchEvent) => {
    if (!isPhone() || e.touches.length !== 1) return;
    const t = e.touches[0];
    if (t.clientX > EDGE) return;
    x0 = t.clientX;
    y0 = t.clientY;
    t0 = performance.now();
    dx = 0;
    active = true;
    decided = false;
  };
  const move = (e: TouchEvent) => {
    if (!active) return;
    const t = e.touches[0];
    const mx = t.clientX - x0;
    const my = t.clientY - y0;
    if (!decided) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      decided = true;
      if (Math.abs(my) > mx) {
        active = false; // défilement vertical : on laisse faire
        return;
      }
    }
    e.preventDefault();
    dx = Math.max(0, mx);
    set(dx, false);
  };
  const end = () => {
    if (!active) return;
    active = false;
    const w = el.clientWidth || window.innerWidth;
    const fast = dx > 40 && dx / Math.max(1, performance.now() - t0) > 0.6;
    if (dx > w * TRIGGER || fast) {
      set(w, true);
      window.setTimeout(() => {
        onBack();
        set(0, false);
      }, 200);
    } else set(0, true);
  };

  el.addEventListener("touchstart", start, { passive: true });
  el.addEventListener("touchmove", move, { passive: false });
  el.addEventListener("touchend", end);
  el.addEventListener("touchcancel", end);
  return () => {
    el.removeEventListener("touchstart", start);
    el.removeEventListener("touchmove", move);
    el.removeEventListener("touchend", end);
    el.removeEventListener("touchcancel", end);
    el.style.transform = "";
  };
}
