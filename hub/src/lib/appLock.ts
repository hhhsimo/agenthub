// Téléphone : l'app se comporte comme une vraie application.
//  - pas de zoom de la page (pincer / double-toucher) : seules les images zoomables ([data-zoomable]) zooment ;
//  - pas de rebond ni de page qui « défile à l'infini » (CSS : page fixe, overscroll-behavior: none) ;
//  - tirer vers le bas en haut d'une liste = actualiser (indicateur en haut, comme une appli native).

const PULL_MAX = 110; // px de tirage affichés au maximum
const PULL_TRIGGER = 70; // px à dépasser pour actualiser

function blockPageZoom() {
  // Safari iOS ignore user-scalable=no : on bloque ses gestes de zoom (sauf dans une zone zoomable)
  const inZoomable = (e: Event) => !!(e.target as HTMLElement | null)?.closest?.("[data-zoomable]");
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
    document.addEventListener(type, (e) => !inZoomable(e) && e.preventDefault(), { passive: false });
  }
  document.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length > 1 && !inZoomable(e)) e.preventDefault();
    },
    { passive: false },
  );
  // double-toucher : bloqué en CSS (touch-action: manipulation sur toute la page), sans avaler les clics rapides
}

/** Zone qui défile sous le doigt (la plus proche), ou null. */
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight + 1) return n;
  }
  return null;
}

function pullToRefresh(onRefresh: () => Promise<unknown>) {
  const ind = document.createElement("div");
  ind.className = "ptr";
  ind.setAttribute("aria-hidden", "true");
  ind.innerHTML = '<span class="ptr-spin"></span>';
  document.body.appendChild(ind);

  let startY = 0;
  let startX = 0;
  let pulling = false;
  let busy = false;
  let dist = 0;
  let scroller: HTMLElement | null = null;

  const show = (d: number, animate = false) => {
    ind.style.transition = animate ? "transform 0.25s ease, opacity 0.25s ease" : "none";
    ind.style.transform = `translate(-50%, ${Math.round(d - 48)}px) rotate(${Math.round(d * 3)}deg)`;
    ind.style.opacity = String(Math.min(1, d / PULL_TRIGGER));
    ind.classList.toggle("ready", d >= PULL_TRIGGER);
  };

  document.addEventListener(
    "touchstart",
    (e) => {
      if (busy || e.touches.length !== 1) return;
      const t = e.target as HTMLElement;
      // pas dans une feuille, la visionneuse, le terminal, un champ de saisie ou une zone zoomable
      if (t.closest("[data-zoomable], [data-no-ptr], [role=dialog], textarea, input, select, .term, .sheet")) return;
      scroller = scrollerOf(t);
      if (scroller && scroller.scrollTop > 0) return;
      startY = e.touches[0].clientY;
      startX = e.touches[0].clientX;
      pulling = true;
      dist = 0;
    },
    { passive: true },
  );
  document.addEventListener(
    "touchmove",
    (e) => {
      if (!pulling) return;
      const dy = e.touches[0].clientY - startY;
      const dx = e.touches[0].clientX - startX;
      if ((scroller && scroller.scrollTop > 0) || dy < 0 || Math.abs(dx) > Math.abs(dy)) {
        if (dist > 0) show(0, true);
        pulling = dy >= 0 && !(scroller && scroller.scrollTop > 0) && Math.abs(dx) <= Math.abs(dy);
        dist = 0;
        return;
      }
      dist = Math.min(PULL_MAX, dy * 0.55); // résistance, comme iOS
      show(dist);
    },
    { passive: true },
  );
  const end = async () => {
    if (!pulling) return;
    pulling = false;
    if (dist < PULL_TRIGGER) {
      show(0, true);
      return;
    }
    busy = true;
    ind.classList.add("busy");
    show(PULL_TRIGGER, true);
    try {
      await Promise.all([onRefresh(), new Promise((r) => setTimeout(r, 500))]);
    } finally {
      busy = false;
      ind.classList.remove("busy");
      show(0, true);
      dist = 0;
    }
  };
  document.addEventListener("touchend", end, { passive: true });
  document.addEventListener("touchcancel", end, { passive: true });
}

export function lockAppGestures(onRefresh: () => Promise<unknown>) {
  if (!window.matchMedia?.("(pointer: coarse)").matches) return; // souris : rien à faire
  document.documentElement.classList.add("touch-app");
  blockPageZoom();
  pullToRefresh(onRefresh);
}
