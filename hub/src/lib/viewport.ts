// iPhone : quand le clavier s'ouvre, Safari ne réduit pas la page (100dvh reste plein écran) et la barre de saisie
// passe sous le clavier. On suit la zone réellement visible (visualViewport) dans --app-h, et on recolle la page
// en haut pour que la barre de saisie reste juste au-dessus du clavier.
// Pièges connus (WebKit, app installée) : `resize` ne part pas toujours, la hauteur peut rester « coincée » après la
// fermeture du clavier, et safe-area-inset-bottom reste appliqué clavier ouvert → on recalcule aussi au focus /
// à la perte de focus, et la classe `kb-open` retire la marge de la barre d'accueil pendant que le clavier est là.
export function trackViewport() {
  const root = document.documentElement;
  // app installée sur l'écran d'accueil d'un iPhone : iOS 26 floute une bande en haut de l'écran (sous l'heure),
  // le CSS (.ios-app) y laisse un espace vide pour que le titre et les boutons restent nets
  const iosApp =
    (navigator as unknown as { standalone?: boolean }).standalone === true ||
    (/iPhone|iPad/.test(navigator.userAgent) && matchMedia("(display-mode: standalone)").matches);
  root.classList.toggle("ios-app", iosApp);
  const vv = window.visualViewport;
  if (!vv) return;
  const apply = () => {
    root.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
    root.classList.toggle("kb-open", window.innerHeight - vv.height > 120);
    // clavier ouvert : Safari fait défiler la page ; on la remet en place (l'app gère elle-même ses zones de défilement)
    if (window.scrollY !== 0 || vv.offsetTop !== 0) window.scrollTo(0, 0);
  };
  const later = () => {
    apply();
    window.setTimeout(apply, 120);
    window.setTimeout(apply, 400); // fin de l'animation du clavier
  };
  vv.addEventListener("resize", apply);
  vv.addEventListener("scroll", apply);
  window.addEventListener("focusin", later);
  window.addEventListener("focusout", later);
  window.addEventListener("orientationchange", () => setTimeout(apply, 300));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && later());
  apply();
}

/** Écran tactile sans clavier physique principal (téléphone, tablette) : Entrée = retour à la ligne. */
export const isTouchFirst = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;

/** Téléphone (largeur < 600 px). */
export const isPhone = () => window.matchMedia?.("(max-width: 599px)").matches ?? false;
