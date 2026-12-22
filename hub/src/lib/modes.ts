import { contractAtLeast, type EffortLevel, type Engine, type PermissionMode, type Session } from "../api/types";
import { tr } from "./i18n";

export type ModeOption = { value: PermissionMode; label: string; hint: string };

// « Auto » (classifieur de Claude Code) par défaut : le moins de validations à la main, sans tout laisser passer.
// « Sans permission » (bypassPermissions) volontairement absent pour Claude : trop risqué en un geste depuis la tablette.
const AUTO: ModeOption = { value: "auto", label: "Auto", hint: tr`Claude Code décide, ne demande que si c'est risqué` };
const EDITS: ModeOption = { value: "acceptEdits", label: tr`Modifs auto`, hint: tr`fichiers modifiés sans demander` };
const ALL: ModeOption = { value: "default", label: tr`Tout valider`, hint: tr`chaque action sensible passe par toi` };
const PLAN: ModeOption = { value: "plan", label: "Plan", hint: tr`propose sans rien toucher` };

// v0.9 : Hermes (modèle local LM Studio) — le Mac propose ses propres modes, « Tout accepter » par défaut.
const HERMES: Partial<Record<PermissionMode, ModeOption>> = {
  bypassPermissions: { value: "bypassPermissions", label: tr`Tout accepter`, hint: tr`Hermes agit sans rien demander` },
  auto: { value: "auto", label: "Auto", hint: tr`ne demande que pour les commandes dangereuses` },
  acceptEdits: { value: "acceptEdits", label: tr`Modifs auto`, hint: tr`fichiers du projet sans demander` },
  default: { value: "default", label: tr`Tout valider`, hint: tr`demande avant chaque modification` },
};

/** Mode « auto » : contrat v0.5 et plus. */
export const hasAuto = (contractVersion: string | undefined) => contractAtLeast(contractVersion, 5);

export function modeOptions(contractVersion: string | undefined): ModeOption[] {
  return hasAuto(contractVersion) ? [AUTO, EDITS, ALL, PLAN] : [EDITS, ALL, PLAN];
}

/** Modes d'un moteur Hermes, dans l'ordre donné par le Mac. */
export function hermesModeOptions(engine: Engine | undefined): ModeOption[] {
  const list = engine?.permissionModes?.length ? engine.permissionModes : (["bypassPermissions", "auto", "acceptEdits", "default"] as PermissionMode[]);
  return list.map((m) => HERMES[m]).filter((x): x is ModeOption => !!x);
}

/** Modes proposés pour une session existante (menu « … »). */
export function sessionModeOptions(s: Pick<Session, "engine">, contractVersion: string | undefined, engines?: Engine[]): ModeOption[] {
  return s.engine === "hermes" ? hermesModeOptions(engines?.find((e) => e.id === "hermes")) : modeOptions(contractVersion);
}

/** Mode d'un nouvel agent : le plus automatique que le serveur sait faire. */
export function defaultMode(contractVersion: string | undefined): PermissionMode {
  return hasAuto(contractVersion) ? "auto" : "acceptEdits";
}

export function modeLabel(m: PermissionMode, engine?: Session["engine"]): string {
  if (engine === "hermes") return HERMES[m]?.label ?? m;
  return [AUTO, EDITS, ALL, PLAN].find((x) => x.value === m)?.label ?? tr`Sans permission`;
}

/** v0.9 : niveaux d'effort de Claude. */
export const EFFORT_LABEL: Record<EffortLevel, string> = { low: tr`Bas`, medium: tr`Moyen`, high: tr`Élevé`, xhigh: tr`Très élevé`, max: "Max" };

/** v0.10 : niveau de réflexion Hermes (valeurs libres du Mac) → libellé. */
const REASONING: Record<string, string> = { off: tr`Aucune`, none: tr`Aucune`, minimal: tr`Minimale`, low: tr`Basse`, medium: tr`Moyenne`, high: tr`Élevée`, on: tr`Activée` };
export const reasoningLabel = (r: string) => REASONING[r.toLowerCase()] ?? r.charAt(0).toUpperCase() + r.slice(1);

/** Nom court d'un modèle LM Studio : « qwen/qwen3.8-27b » → « qwen3.8-27b ». */
export const shortModel = (id?: string | null) => (id ?? "").split("/").pop() || tr`modèle local`;
