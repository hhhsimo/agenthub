import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { HUB_HOME, isInside } from "./platform.js";
import { tr } from "./i18n.js";
import { SERVER_ROOT } from "./config.js";
import { createSession, requireSession } from "./sessions/manager.js";
import { getMessages } from "./store.js";
import { ApiError, type Message, type PermissionMode, type Session } from "./types.js";

/**
 * §7 decies (v0.17) — « Continuer avec… » : ouvre une session d'une autre IA dans le même projet, avec un résumé du travail.
 * Le résumé est fait ici, depuis l'historique et git, sans appeler l'IA de départ : il marche aussi quand son quota est épuisé.
 * Il contient les demandes, les réponses, les fichiers et les commandes, jamais le contenu renvoyé par les outils.
 */

const run = promisify(execFile);
const DIR = path.join(HUB_HOME, "handoffs");
const NAMES = { claude: "Claude", hermes: "Hermes", gemini: "Gemini", codex: "Codex" } as const;
const TARGETS = ["claude", "gemini", "codex"] as const;
const MAX_TURNS_CHARS = 40_000;

const nameOf = (s: Session) => NAMES[s.engine ?? "claude"];
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n).trimEnd()} […]` : t);

/** Valeurs secrètes connues : fichiers .env du serveur agent-hub et du projet. */
function knownSecrets(cwd: string): string[] {
  const out = new Set<string>();
  for (const dir of new Set([SERVER_ROOT, cwd])) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => /^\.env(\.|$)/.test(n) && !/example|sample|template/i.test(n));
    } catch {
      /* dossier illisible */
    }
    for (const n of names) {
      try {
        for (const l of fs.readFileSync(path.join(dir, n), "utf8").split("\n")) {
          const m = l.match(/^\s*(?:export\s+)?(\w+)\s*=\s*["']?(.*?)["']?\s*$/);
          if (m && m[2].length >= 8 && /TOKEN|KEY|SECRET|PASS|PWD|CREDENTIAL|DATABASE_URL|DSN/i.test(m[1])) out.add(m[2]);
        }
      } catch {
        /* fichier illisible */
      }
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Longue chaîne sans mots, avec minuscules, majuscules et chiffres mêlés : jeton probable. */
const looksRandom = (x: string) => /[a-z]/.test(x) && /[A-Z]/.test(x) && /\d/.test(x) && (x.match(/[a-z][A-Z]|[A-Z]\d|\d[A-Za-z]|[A-Za-z]\d/g) ?? []).length >= 6;

/** Au mieux : clés, jetons et mots de passe retirés avant de passer le texte à une autre IA. */
export function redact(t: string, known: string[] = []): string {
  for (const k of known) t = t.split(k).join("[removed]");
  return t
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[removed]")
    .replace(/\b(sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AIza[\w-]{30,}|AKIA[A-Z0-9]{16}|xox[abprs]-[\w-]{10,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+)/g, "[removed]")
    .replace(/\b(Bearer\s+)[\w.~+/=-]{16,}/gi, "$1[removed]")
    .replace(/((?:token|secret|password|passwd|mot de passe|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?)[^\s"'`,;]{8,}/gi, "$1[removed]")
    .replace(/[A-Za-z0-9_-]{24,}/g, (x) => (looksRandom(x) ? "[removed]" : x));
}

type Turn = { user: string; answer: string };

/** Un tour = une demande de l'utilisateur + le dernier texte de l'agent avant la demande suivante. */
export function turnsOf(messages: Message[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of messages) {
    if (m.parentToolUseId || m.kind !== "text" || !m.text?.trim()) continue;
    const text = m.text.trim();
    if (m.role === "user") {
      if (/^<(task-notification|system-reminder|command-|local-command)/.test(text)) continue;
      turns.push({ user: text, answer: "" });
    } else if (m.role === "assistant") {
      if (!turns.length) turns.push({ user: "", answer: "" });
      turns.at(-1)!.answer = text;
    }
  }
  return turns;
}

function filesAndCommands(messages: Message[], cwd: string) {
  const files = new Set<string>();
  const commands: string[] = [];
  for (const m of messages) {
    if (m.kind !== "tool_use" || !m.tool) continue;
    const i = m.tool.input;
    const file = i.file_path ?? i.notebook_path;
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(m.tool.name) && typeof file === "string") {
      files.delete(file); // les derniers modifiés en fin de liste
      files.add(file);
    }
    if (m.tool.name === "Bash" && typeof i.command === "string") commands.push(cut(i.command.replace(/\s+/g, " ").trim(), 200));
  }
  const rel = (f: string) => (isInside(cwd, f) ? path.relative(cwd, f) : f);
  return { files: [...files].map(rel).slice(-60), commands: commands.slice(-15) };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    return (await run("git", ["-C", cwd, ...args], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })).stdout.trimEnd();
  } catch {
    return "";
  }
}

export async function buildHandoff(s: Session, messages: Message[]): Promise<string> {
  const turns = turnsOf(messages);
  const { files, commands } = filesAndCommands(messages, s.projectPath);
  const [branch, status, log] = await Promise.all([
    git(s.projectPath, "branch", "--show-current"),
    git(s.projectPath, "status", "--short"),
    git(s.projectPath, "log", "--oneline", "-n", "12"),
  ]);
  // Tours gardés du plus récent au plus ancien, dans la limite ; la première demande (l'objectif) toujours.
  const long = (t: string) => t.startsWith("This session is being continued"); // résumé de Claude Code après compression : précieux
  const block = (t: Turn, last: boolean) =>
    [t.user && `${tr`**Utilisateur :**`} ${cut(t.user, long(t.user) ? 12_000 : 2000)}`, t.answer && `**${nameOf(s)} :** ${cut(t.answer, last ? 8000 : 1200)}`].filter(Boolean).join("\n\n");
  const kept: string[] = [];
  let size = 0;
  let from = turns.length;
  while (from > 0) {
    const b = block(turns[from - 1], from === turns.length);
    if (kept.length && size + b.length > MAX_TURNS_CHARS) break;
    kept.unshift(b);
    size += b.length;
    from--;
  }
  if (from > 0) kept.unshift(block(turns[0], false), ...(from > 1 ? [tr`_(${from - 1} échanges plus anciens non repris)_`] : []));
  const list = (l: string[]) => l.map((x) => `- \`${x}\``).join("\n");
  const parts = [
    tr`# Reprise d'un travail commencé avec ${nameOf(s)}`,
    [tr`- Conversation : ${s.title}`, tr`- Projet : ${s.projectPath}`, ...(branch ? [tr`- Branche git : ${branch}`] : [])].join("\n"),
    tr`Résumé automatique : les réponses sont abrégées et peuvent être dépassées. Le code et git font foi.`,
    `## Conversation\n\n${kept.join("\n\n---\n\n")}`,
    files.length && `## ${tr`Fichiers modifiés par ${nameOf(s)} (les plus récents en dernier)`}\n\n${list(files)}`,
    commands.length && `## ${tr`Dernières commandes lancées`}\n\n${list(commands)}`,
    branch && `## ${tr`Git au moment de la reprise`}\n\n${tr`Modifications non commitées :`}\n\n\`\`\`\n${cut(status || tr`aucune`, 4000)}\n\`\`\`\n\n${tr`Derniers commits :`}\n\n\`\`\`\n${log}\n\`\`\``,
  ];
  return redact(parts.filter(Boolean).join("\n\n"), knownSecrets(s.projectPath)) + "\n";
}

export type HandoffBody = { engine?: unknown; prompt?: unknown; model?: unknown; permissionMode?: unknown; openWindow?: unknown };

/** POST /api/sessions/:id/handoff — la session de départ reste ouverte et inchangée. */
export async function handoff(id: string, body: HandoffBody): Promise<Session> {
  const s = requireSession(id);
  const engine = body.engine as (typeof TARGETS)[number];
  if (!TARGETS.includes(engine)) throw new ApiError(400, "bad_request", tr`engine doit valoir ${TARGETS.map((t) => `"${t}"`).join(", ")}`);
  if (engine === (s.engine ?? "claude")) throw new ApiError(400, "bad_request", tr`Cette session utilise déjà ${NAMES[engine]}`);
  if (s.status === "running" || s.status === "waiting_permission") {
    throw new ApiError(409, "conflict", tr`${nameOf(s)} travaille encore : attends la fin du tour ou interromps-le, sinon les deux modifieraient les mêmes fichiers`);
  }
  const messages = getMessages(id, 0, Number.MAX_SAFE_INTEGER).messages;
  if (!turnsOf(messages).some((t) => t.user)) throw new ApiError(409, "conflict", tr`Rien à transmettre : cette conversation est vide`);

  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const file = path.join(DIR, `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}.md`);
  fs.writeFileSync(file, await buildHandoff(s, messages), { mode: 0o600 });

  const extra = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const prompt = [
    tr`Tu reprends un travail commencé avec ${nameOf(s)} dans ce projet. Lis d'abord en entier ce résumé : ${file}`,
    [engine === "claude" ? "" : tr`Lis aussi CLAUDE.md à la racine du projet s'il existe : ce sont les règles à suivre.`, tr`Vérifie l'état réel du code avant de te fier au résumé, et ne refais pas ce qui est déjà fait.`].filter(Boolean).join(" "),
    extra ? tr`Ensuite, fais ceci : ${extra}` : tr`Ensuite, dis-moi en quelques lignes où en est le travail et ce qu'il reste à faire, puis attends ma consigne. Ne modifie rien pour l'instant.`,
  ].join("\n\n");
  return createSession({
    engine,
    runIn: "terminal",
    projectPath: s.projectPath,
    prompt,
    title: tr`Suite · ${s.title.replace(/^(\(tmux\) |\(terminal\) |Suite · |Next · )+/, "")}`.slice(0, 80),
    model: body.model,
    permissionMode: body.permissionMode as PermissionMode | undefined,
    openWindow: body.openWindow,
  });
}
