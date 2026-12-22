import fs from "node:fs";
import path from "node:path";
import { EN } from "./i18n.en.js";
import { HUB_HOME } from "./platform.js";

/**
 * Messages du serveur (erreurs, notifications, messages « système » des sessions) : écrits en français avec tr`…`,
 * traduits par i18n.en.ts. La langue est celle du dernier appareil qui a parlé au serveur (en-tête Accept-Language),
 * retenue d'un démarrage à l'autre ; avant ça, celle du système. AGENT_HUB_LANG=fr|en pour l'imposer.
 */

export type Lang = "fr" | "en";
const FILE = path.join(HUB_HOME, "lang");
const forced = parse(process.env.AGENT_HUB_LANG);
let current: Lang = forced ?? remembered() ?? parse(Intl.DateTimeFormat().resolvedOptions().locale) ?? "en";

/** « fr-CA,fr;q=0.9,en » → "fr" ; toute autre langue → "en" ; rien d'exploitable (curl : absent, node : « * ») → undefined. */
function parse(v: string | undefined): Lang | undefined {
  const first = v?.trim().split(/[,;_-]/)[0].toLowerCase();
  return !first || !/^[a-z]{2,3}$/.test(first) ? undefined : first === "fr" ? "fr" : "en";
}

function remembered(): Lang | undefined {
  try {
    return parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return undefined;
  }
}

export function useLanguageOf(acceptLanguage: string | undefined) {
  const l = forced ?? parse(acceptLanguage);
  if (!l || l === current) return;
  current = l;
  try {
    fs.mkdirSync(HUB_HOME, { recursive: true });
    fs.writeFileSync(FILE, l);
  } catch {
    /* retenue seulement jusqu'au prochain arrêt */
  }
}

export const currentLang = () => current;

export function tr(strings: TemplateStringsArray, ...values: unknown[]): string {
  const key = strings.reduce((a, b, i) => `${a}{${i - 1}}${b}`);
  const text = current === "en" ? (EN[key] ?? key) : key;
  return text.replace(/\{(\d+)\}/g, (_m, i) => String(values[Number(i)] ?? ""));
}
