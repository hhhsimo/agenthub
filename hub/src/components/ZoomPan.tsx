// Zoom maison pour les images (visionneuse, écran du Mac) : pincer pour zoomer, glisser pour se déplacer,
// double-toucher pour zoomer / revenir. Seule l'image bouge : la page reste fixe (le zoom du navigateur, lui,
// faisait partir toute l'app dans tous les sens sur iPhone).
import { useEffect, useRef, type ReactNode } from "react";

const MAX = 8;

type Props = {
  children: ReactNode; // une <img> (ou tout élément) affichée en « contain » dans la zone
  /** glisser horizontalement sans zoom (image suivante / précédente) */
  onSwipe?: (dir: 1 | -1) => void;
  /** toucher simple sans bouger (ex. masquer les barres) */
  onTap?: () => void;
  /** change → zoom remis à 1 (autre image) ; inchangé → le zoom reste (capture rafraîchie en direct) */
  resetKey?: unknown;
  className?: string;
};

export function ZoomPan({ children, onSwipe, onTap, resetKey, className }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const t = useRef({ s: 1, x: 0, y: 0 });
  const cb = useRef({ onSwipe, onTap });
  cb.current = { onSwipe, onTap };

  useEffect(() => {
    t.current = { s: 1, x: 0, y: 0 };
    apply(false);
  }, [resetKey]);

  /** taille affichée du contenu (image en contain), pour borner le déplacement */
  const contentSize = () => {
    const b = box.current!.getBoundingClientRect();
    const img = layer.current?.querySelector("img, video") as HTMLImageElement | HTMLVideoElement | null;
    const nw = img ? ("naturalWidth" in img ? img.naturalWidth : img.videoWidth) : 0;
    const nh = img ? ("naturalHeight" in img ? img.naturalHeight : img.videoHeight) : 0;
    if (!nw || !nh) return { bw: b.width, bh: b.height, w: b.width, h: b.height };
    const k = Math.min(b.width / nw, b.height / nh);
    return { bw: b.width, bh: b.height, w: nw * k, h: nh * k };
  };

  const clamp = () => {
    const c = t.current;
    c.s = Math.min(MAX, Math.max(1, c.s));
    const { bw, bh, w, h } = contentSize();
    const mx = Math.max(0, (w * c.s - bw) / 2);
    const my = Math.max(0, (h * c.s - bh) / 2);
    c.x = Math.min(mx, Math.max(-mx, c.x));
    c.y = Math.min(my, Math.max(-my, c.y));
    if (c.s === 1) c.x = c.y = 0;
  };

  function apply(animate: boolean) {
    const el = layer.current;
    if (!el) return;
    const { s, x, y } = t.current;
    el.style.transition = animate ? "transform 0.2s ease-out" : "none";
    el.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${s})`;
    box.current?.classList.toggle("zoomed", s > 1.01);
  }

  /** zoom vers `ns` en gardant le point (px, py) (relatif au centre de la zone) sous le doigt */
  const zoomAt = (ns: number, px: number, py: number) => {
    const c = t.current;
    const k = Math.min(MAX, Math.max(1, ns)) / c.s;
    c.x = px - (px - c.x) * k;
    c.y = py - (py - c.y) * k;
    c.s *= k;
  };

  useEffect(() => {
    const el = box.current!;
    const pts = new Map<number, { x: number; y: number }>();
    let start: { s: number; x: number; y: number; dist: number; mx: number; my: number; px: number; py: number; t: number } | null = null;
    let moved = false;
    let lastTap = 0;
    let tapTimer = 0;

    const rel = (x: number, y: number) => {
      const b = el.getBoundingClientRect();
      return { x: x - (b.left + b.width / 2), y: y - (b.top + b.height / 2) };
    };
    const snapshot = () => {
      const p = [...pts.values()];
      const mx = p.reduce((a, q) => a + q.x, 0) / p.length;
      const my = p.reduce((a, q) => a + q.y, 0) / p.length;
      const dist = p.length > 1 ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) : 0;
      start = { ...t.current, dist, mx, my, px: p[0].x, py: p[0].y, t: Date.now() };
    };

    const down = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if ((e.target as HTMLElement).closest("button, a, input, select, video[controls]")) return;
      el.setPointerCapture?.(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) moved = false;
      snapshot();
    };
    const move = (e: PointerEvent) => {
      if (!pts.has(e.pointerId) || !start) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const p = [...pts.values()];
      const c = t.current;
      if (p.length >= 2 && start.dist > 0) {
        moved = true;
        const mx = (p[0].x + p[1].x) / 2;
        const my = (p[0].y + p[1].y) / 2;
        const dist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
        // repartir de l'état au début du geste : zoom autour du point de départ, puis suivre le déplacement des doigts
        c.s = start.s;
        c.x = start.x;
        c.y = start.y;
        const o = rel(start.mx, start.my);
        zoomAt(start.s * (dist / start.dist), o.x, o.y);
        c.x += mx - start.mx;
        c.y += my - start.my;
        clamp();
        apply(false);
      } else if (p.length === 1) {
        const dx = p[0].x - start.px;
        const dy = p[0].y - start.py;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
        if (c.s > 1.01) {
          c.x = start.x + dx;
          c.y = start.y + dy;
          clamp();
          apply(false);
        }
      }
    };
    const up = (e: PointerEvent) => {
      if (!pts.has(e.pointerId) || !start) return;
      const was = pts.size;
      const last = pts.get(e.pointerId)!;
      pts.delete(e.pointerId);
      if (pts.size > 0) {
        snapshot(); // un doigt levé pendant le pincement : continuer avec l'autre sans saut
        return;
      }
      const c = t.current;
      const dx = last.x - start.px;
      const dy = last.y - start.py;
      if (was === 1 && c.s <= 1.01 && moved && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        cb.current.onSwipe?.(dx < 0 ? 1 : -1);
      } else if (!moved && Date.now() - start.t < 350) {
        const now = Date.now();
        if (now - lastTap < 300) {
          // double-toucher : zoom ×2,5 sur le point touché, ou retour à 1
          window.clearTimeout(tapTimer);
          lastTap = 0;
          if (c.s > 1.01) t.current = { s: 1, x: 0, y: 0 };
          else {
            const o = rel(last.x, last.y);
            zoomAt(2.5, o.x, o.y);
          }
          clamp();
          apply(true);
          return;
        }
        lastTap = now;
        tapTimer = window.setTimeout(() => cb.current.onTap?.(), 300);
      }
      if (c.s < 1.01) {
        t.current = { s: 1, x: 0, y: 0 };
        apply(true);
      }
      start = null;
    };
    // PC : molette / pincement du pavé tactile (ctrl+molette) = zoom ; molette zoomée = déplacement
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const c = t.current;
      if (e.ctrlKey || c.s <= 1.01) {
        const o = rel(e.clientX, e.clientY);
        zoomAt(c.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), o.x, o.y);
      } else {
        c.x -= e.deltaX;
        c.y -= e.deltaY;
      }
      clamp();
      apply(false);
    };

    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      window.clearTimeout(tapTimer);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.removeEventListener("wheel", wheel);
    };
  }, []);

  return (
    <div ref={box} className={`zoompan${className ? ` ${className}` : ""}`} data-zoomable>
      <div ref={layer} className="zoompan-layer">
        {children}
      </div>
    </div>
  );
}
