import { EN } from "./i18n.en";

/**
 * Textes de l'app : écrits en français dans le code avec tr`…`, traduits par le dictionnaire i18n.en.ts.
 * Clé = le texte français, chaque ${valeur} étant remplacée par {0}, {1}… `npm run i18n` signale les oublis.
 */

export type Lang = "fr" | "en";
const KEY = "agent-hub.lang";

function saved(): Lang | undefined {
  try {
    const v = localStorage.getItem(KEY);
    return v === "fr" || v === "en" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Langue choisie dans les Réglages, sinon celle du navigateur : français s'il est en français, anglais pour tout le reste. */
export const langChoice = saved() ?? "auto";
export const lang: Lang = saved() ?? (/^fr\b/i.test(navigator.language || "") ? "fr" : "en");
/** Dates et nombres : le format régional du navigateur s'il parle la langue de l'app. */
export const locale = (navigator.language || "").toLowerCase().startsWith(lang) ? navigator.language : lang === "fr" ? "fr-FR" : "en-US";
document.documentElement.lang = lang;

/** Change la langue et recharge l'app (beaucoup de textes sont calculés au démarrage). */
export function setLang(v: Lang | "auto") {
  try {
    if (v === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, v);
  } catch {
    // stockage indisponible : la langue du navigateur reste
  }
  location.reload();
}

const show = (v: unknown) => (v === null || v === undefined || v === false ? "" : String(v));

export function tr(strings: TemplateStringsArray, ...values: unknown[]): string {
  const key = strings.reduce((a, b, i) => `${a}{${i - 1}}${b}`);
  const text = lang === "en" ? (EN[key] ?? key) : key;
  return text.replace(/\{(\d+)\}/g, (_m, i) => show(values[Number(i)]));
}
