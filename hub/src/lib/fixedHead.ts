// iPhone (iOS 26) : Safari floute tout seul le haut de la zone qui défile (« scroll edge effect »), ce qui rendait
// l'en-tête flou et dur à lire. Un élément en position: fixed tout en haut est traité comme une barre et reste net.
// Sur téléphone, l'en-tête est donc fixé (CSS `.fixed-head`) et son parent reçoit sa hauteur dans --head-h pour
// réserver la place.
import { useEffect, useRef } from "react";

/** `key` : à changer quand l'en-tête apparaît (ex. la session vient d'arriver) pour remesurer. */
export function useFixedHead<T extends HTMLElement>(key: unknown = 0) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent || typeof ResizeObserver === "undefined") return;
    const apply = () => parent.style.setProperty("--head-h", `${el.offsetHeight}px`);
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    apply();
    return () => ro.disconnect();
  }, [key]);
  return ref;
}
