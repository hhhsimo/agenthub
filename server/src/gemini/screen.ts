import type { SessionStatus } from "../types.js";

/**
 * État d'Antigravity CLI (`agy`) lu sur l'écran du terminal. Comme pour Claude Code, on ne regarde que le pied :
 * - zone de saisie : ligne « > » juste sous un trait ───, refermée par un second trait, puis la barre d'état ;
 *   « esc to cancel » dans la barre (ou un spinner ⣷ juste au-dessus de la saisie) → running, sinon waiting_input ;
 * - pas de zone de saisie et « ↑/↓ Navigate » → boîte de dialogue (permission, dossier à approuver…) ;
 * - sinon undefined : écran illisible, on ne touche à rien.
 */
export type GeminiScreen = { status: SessionStatus; dialog?: GeminiDialog };
/**
 * Demande de permission lisible : commande ou action demandée, première réponse = « Yes ».
 * `sub` : demande d'un sous-agent (navigateur…), affichée au-dessus de la saisie ; `site` : domaine visé dans Chrome.
 */
export type GeminiDialog = { what: string; question: string; trust?: boolean; sub?: boolean; site?: string };

const RULE = /^─{3,}/;
const AGENT_ROW = /^\s+\S\s+Agent\(/;

/**
 * Zone de saisie : entre les deux derniers traits de l'écran, avec au plus la barre d'état dessous. Un ancien message
 * (« > … » sous un trait, lui aussi) suivi d'une boîte de dialogue ne doit pas être pris pour elle.
 */
export function inputBox(lines: string[]): { start: number; end: number } | undefined {
  let end = lines.findLastIndex((l) => RULE.test(l));
  // Sous-agents : une liste « ● Agent(…) » et un trait de plus sous la zone de saisie.
  const above = lines.slice(0, Math.max(0, end)).findLastIndex((l) => RULE.test(l));
  if (above >= 0 && end - above > 1 && lines.slice(above + 1, end).every((l) => /^\s+\S/.test(l)) && lines.slice(above + 1, end).some((l) => AGENT_ROW.test(l))) {
    return boxEndingAt(lines, above);
  }
  if (end < 0 || lines.length - 1 - end > 4) return undefined;
  return boxEndingAt(lines, end);
}

function boxEndingAt(lines: string[], end: number): { start: number; end: number } | undefined {
  const top = lines.slice(0, end).findLastIndex((l) => RULE.test(l));
  return top >= 0 && /^>/.test(lines[top + 1] ?? "") && top + 1 < end ? { start: top + 1, end } : undefined;
}

export function readGeminiScreen(screen: string): GeminiScreen | undefined {
  const lines = screen.replace(/\s+$/, "").split("\n").slice(-60);
  const box = inputBox(lines);
  if (box) {
    const foot = lines.slice(box.end + 1).join("\n");
    const above = lines.slice(Math.max(0, box.start - 5), box.start - 1);
    const asked = subagentDialog(lines.slice(0, box.start - 1));
    if (asked) return { status: "waiting_permission", dialog: asked };
    // Un sous-agent travaille encore : la conversation n'est pas finie, même si la saisie est libre.
    if (lines.slice(box.end + 1).some((l) => AGENT_ROW.test(l) && !/Messaged Parent|Done|Completed|Finished|Failed|Idle|Killed|Cancell?ed/i.test(l))) return { status: "running" };
    if (/esc to cancel/i.test(foot) || above.some((l) => /^\s*[\u2801-\u28ff]\s/.test(l))) return { status: "running" };
    return { status: "waiting_input" };
  }
  const tail = lines.slice(-25);
  if (!tail.slice(-6).some((l) => /↑\/↓ Navigate/.test(l))) return undefined;
  // Premier lancement dans un dossier : « Do you trust the contents of this project? », réponse « Yes » déjà choisie.
  const access = tail.findLastIndex((l) => /^\s*Accessing workspace:/.test(l));
  if (access >= 0 && tail.some((l) => /Do you trust the contents/.test(l)) && tail.some((l) => /^\s*>\s*Yes, I trust/.test(l))) {
    const folder = tail.slice(access + 1).find((l) => l.trim())?.trim() ?? "";
    return { status: "waiting_permission", dialog: { what: folder, question: "trust", trust: true } };
  }
  const start = tail.findLastIndex((l) => /^\s*Requesting permission for:/.test(l));
  const first = tail.findIndex((l, i) => i > start && /^\s*>\s*1\.\s*Yes\b/.test(l));
  if (start < 0 || first < 0) return { status: "waiting_permission" };
  const body = tail.slice(start + 1, first).map((l) => l.trim()).filter(Boolean);
  const question = body.length > 1 ? body.pop()! : "";
  return { status: "waiting_permission", dialog: { what: body.join("\n"), question } };
}

/** Encadré « ┃ browser: … needs approval for <outil> / <cible> / ctrl+k approve » juste au-dessus de la saisie. */
function subagentDialog(above: string[]): GeminiDialog | undefined {
  const panel: string[] = [];
  for (let i = above.length - 1; i >= 0; i--) {
    const m = above[i].match(/^\s*┃ ?(.*)$/);
    if (m) panel.unshift(m[1].trim());
    else if (panel.length || above[i].trim()) break;
  }
  const head = panel.findLastIndex((l) => /needs approval for /.test(l));
  const foot = panel.findLastIndex((l) => /ctrl\+k approve/.test(l));
  if (head < 0 || foot < head) return undefined;
  const tool = panel[head].match(/needs approval for (.+)$/)![1].trim();
  const target = panel.slice(head + 1, foot).filter((l) => l && !RULE.test(l)).join("\n");
  const chrome = /^McpChromeDevtools/.test(tool);
  const site = chrome && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(target) ? target.toLowerCase() : undefined;
  return { what: target || tool, question: tool.replace(/^McpChromeDevtools/, ""), sub: true, ...(site ? { site } : {}) };
}
