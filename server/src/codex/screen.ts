import type { CliDialog, CliScreen, InputBox } from "../cli/screenSession.js";

/**
 * État de Codex CLI lu sur l'écran (relevé sur la 0.180.0) :
 * - zone de saisie : ligne « › » sous un trait ───, refermée par un second trait, puis la barre d'état ;
 *   « • Working (2s • esc to interrupt) » au-dessus → running, sinon waiting_input ;
 * - pas de zone de saisie, « › 1. … » et « enter to confirm » / « enter continue » / « enter select » → boîte de dialogue
 *   (sous Windows, Codex demande aussi quelle protection installer : à choisir dans l'onglet Terminal).
 */
export type CodexDialog = CliDialog & { trust?: boolean; always?: boolean };

const RULE = /^─{3,}/;

export function codexInputBox(lines: string[]): InputBox | undefined {
  const end = lines.findLastIndex((l) => RULE.test(l));
  if (end < 0 || lines.length - 1 - end > 6) return undefined;
  const top = lines.slice(0, end).findLastIndex((l) => RULE.test(l));
  return top >= 0 && /^›/.test(lines[top + 1] ?? "") ? { start: top + 1, end } : undefined;
}

export function readCodexScreen(screen: string): CliScreen<CodexDialog> | undefined {
  const lines = screen.replace(/\s+$/, "").split("\n").slice(-60);
  const box = codexInputBox(lines);
  if (box) {
    const working = lines.slice(Math.max(0, box.start - 14), box.start - 1).some((l) => /^\s*\S .*\(.*esc to interrupt\)/.test(l));
    return { status: working ? "running" : "waiting_input" };
  }
  const tail = lines.slice(-40);
  if (!tail.slice(-3).some((l) => /enter (to confirm|continue|select)|esc to cancel/i.test(l))) return undefined;
  const first = tail.findLastIndex((l) => /^\s*›\s*1\.\s/.test(l));
  if (first < 0) return { status: "waiting_permission" };
  const trust = tail.findLastIndex((l) => /^\s*Trust this folder\?/.test(l));
  if (trust >= 0 && /Trust and continue/.test(tail[first])) {
    const folder = tail.slice(0, trust).findLast((l) => /^\s*\//.test(l))?.trim() ?? "";
    return { status: "waiting_permission", dialog: { what: folder, question: "trust", trust: true } };
  }
  const start = tail.slice(0, first).findLastIndex((l) => /^\s*(Would you like|Do you want|Allow )/.test(l));
  if (start < 0 || !/1\.\s*(Yes|Allow|Approve)/.test(tail[first])) return { status: "waiting_permission" };
  const body = tail.slice(start + 1, first).map((l) => l.trim()).filter(Boolean);
  const reason = body.find((l) => /^Reason:/.test(l))?.replace(/^Reason:\s*/, "");
  const cmd = body.findIndex((l) => l.startsWith("$ "));
  const what = cmd >= 0 ? body.slice(cmd).join("\n").slice(2) : body.filter((l) => !/^(Reason|Environment):/.test(l)).join("\n") || tail[start].trim();
  // « 2. Yes, and don't ask again for commands that start with … (p) »
  const always = tail.slice(first + 1).some((l) => /^\s*2\.\s*Yes, and don't ask again/.test(l)) && tail.slice(first + 1).join(" ").includes("(p)");
  return { status: "waiting_permission", dialog: { what, question: reason ?? tail[start].trim(), ...(always ? { always: true } : {}) } };
}
