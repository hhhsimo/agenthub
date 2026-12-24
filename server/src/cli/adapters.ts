import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Engine } from "../hermes/engines.js";
import type { PermissionMode, Session } from "../types.js";
import { IS_WIN } from "../platform.js";
import { agyBin, GEMINI_DIR, geminiEngine, geminiSettings, writeGeminiSettingsFile } from "../gemini/engine.js";
import { GeminiSession, geminiTranscriptFile } from "../gemini/geminiSession.js";
import { readGeminiScreen } from "../gemini/screen.js";
import { codexBin, codexEngine, CODEX_MODE_FLAGS } from "../codex/engine.js";
import { CodexSession } from "../codex/codexSession.js";
import { codexRollouts, rolloutMeta } from "../codex/rollouts.js";
import { readCodexScreen } from "../codex/screen.js";
import type { CliLaunch } from "./monitor.js";
import type { ScreenSession } from "./screenSession.js";

/** Ce qui change d'un agent en ligne de commande à l'autre ; le suivi et le lancement communs sont dans monitor.ts. */

const run = promisify(execFile);

export type CliEngine = "gemini" | "codex";
export type CliAdapter = {
  id: CliEngine;
  label: string;
  /** Nom du processus (colonne comm de ps). */
  process: RegExp;
  bin(): string | undefined;
  engine(): Engine;
  /** Au démarrage du serveur. */
  start(): void;
  create(session: Session, paneId: string): ScreenSession;
  /** L'écran est-il celui d'une session interactive (saisie ou dialogue) ? */
  readable(screen: string): boolean;
  /** Conversation en cours dans ce terminal ; undefined tant qu'elle n'existe pas. */
  findConversation(o: { pid: number; startedAt?: number; cwd: string; current?: string; taken: Set<string> }): Promise<string | undefined>;
  args(o: CliLaunch): string[];
};

const GEMINI_MODE_FLAG: Partial<Record<PermissionMode, string>> = { auto: "auto", acceptEdits: "accept-edits", plan: "plan" };

const gemini: CliAdapter = {
  id: "gemini",
  label: "Gemini",
  process: /(^|\/)(antigravity|agy)$/,
  bin: agyBin,
  engine: geminiEngine,
  start() {
    geminiEngine();
    writeGeminiSettingsFile();
  },
  create: (session, paneId) => new GeminiSession(session, paneId),
  readable: (screen) => !!readGeminiScreen(screen),
  /** agy garde un verrou presence/<id>.lock (créé au premier message). */
  async findConversation({ pid, startedAt, cwd, current, taken }) {
    if (IS_WIN) return current ?? recentGeminiConversation(cwd, startedAt ?? (await processStart(pid)), taken);
    const out = await run(fs.existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof", ["-n", "-P", "-p", String(pid)], { maxBuffer: 8 * 1024 * 1024, timeout: 5000 }).then(
      (r) => r.stdout,
      (e: { stdout?: string }) => e.stdout ?? "", // lsof sort en 1 pour un simple avertissement
    );
    const ids = [...new Set([...out.matchAll(/antigravity-cli\/presence\/([0-9a-f-]{36})\.lock/g)].map((m) => m[1]))];
    if (ids.length < 2) return ids[0];
    // Plusieurs verrous (sous-agents…) : la conversation au transcript le plus récent.
    const at = (id: string) => {
      try {
        return fs.statSync(geminiTranscriptFile(id)).mtimeMs;
      } catch {
        return 0;
      }
    };
    return ids.sort((a, b) => at(b) - at(a))[0];
  },
  args(o) {
    const args: string[] = [];
    if (GEMINI_MODE_FLAG[o.permissionMode]) args.push("--mode", GEMINI_MODE_FLAG[o.permissionMode]!);
    if (o.model) args.push("--model", o.model);
    if (o.resumeConversationId) args.push("--conversation", o.resumeConversationId);
    const settings = geminiSettings(o.permissionMode);
    if (Object.keys(settings).length) args.push("--settings", JSON.stringify(settings));
    if (o.prompt) args.push(`--prompt-interactive=${o.prompt}`);
    return args;
  },
};

/**
 * Windows n'a pas lsof : verrous créés depuis le lancement ; s'il y en a plusieurs, celui que agy dit être le dernier
 * de ce dossier.
 */
function recentGeminiConversation(cwd: string, startedAt: number, taken: Set<string>): string | undefined {
  try {
    const dir = path.join(GEMINI_DIR, "presence");
    const ids = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".lock") && fs.statSync(path.join(dir, n)).mtimeMs >= startedAt - 3000)
      .map((n) => n.slice(0, -5))
      .filter((id) => !taken.has(id));
    if (ids.length < 2) return ids[0];
    const last = JSON.parse(fs.readFileSync(path.join(GEMINI_DIR, "cache", "last_conversations.json"), "utf8")) as Record<string, string>;
    return ids.find((id) => Object.entries(last).some(([d, v]) => v === id && path.relative(d, cwd) === ""));
  } catch {
    return undefined;
  }
}

const starts = new Map<number, number>();
async function processStart(pid: number): Promise<number> {
  const known = starts.get(pid);
  if (known) return known;
  // Durée depuis le lancement ([[jj-]hh:]mm:ss) : ne dépend pas de la langue du Mac.
  const { stdout } = await run("ps", ["-o", "etime=", "-p", String(pid)]);
  const m = stdout.trim().match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/);
  if (!m) return Date.now();
  const [d, h, min, s] = m.slice(1).map((x) => Number(x ?? 0));
  const at = Date.now() - (((d * 24 + h) * 60 + min) * 60 + s) * 1000;
  starts.set(pid, at);
  return at;
}

const codex: CliAdapter = {
  id: "codex",
  label: "Codex",
  process: /(^|\/)codex$/,
  bin: codexBin,
  engine: codexEngine,
  start: () => void codexEngine(),
  create: (session, paneId) => new CodexSession(session, paneId),
  readable: (screen) => !!readCodexScreen(screen),
  /**
   * Codex ne garde pas son historique ouvert : on prend celui du même dossier, écrit depuis le lancement et pas déjà
   * suivi. Une session neuve commence juste après le lancement ; une reprise a commencé avant mais vient d'être modifiée.
   */
  async findConversation({ pid, startedAt, cwd, current, taken }) {
    if (current) return current;
    const since = (startedAt ?? (await processStart(pid))) - 3000;
    const mine = codexRollouts()
      .filter((r) => r.mtimeMs >= since && !taken.has(r.id))
      .map((r) => ({ ...r, meta: rolloutMeta(r.file) }))
      .filter((r) => r.meta?.interactive && path.relative(r.meta.cwd, cwd) === "");
    const fresh = mine.filter((r) => r.meta!.startedAt >= since).sort((a, b) => a.meta!.startedAt - b.meta!.startedAt);
    return (fresh[0] ?? mine.sort((a, b) => b.mtimeMs - a.mtimeMs)[0])?.id;
  },
  args(o) {
    const args = o.resumeConversationId ? ["resume", o.resumeConversationId] : [];
    args.push(...(CODEX_MODE_FLAGS[o.permissionMode] ?? []));
    if (o.model) args.push("--model", o.model);
    if (o.effort) args.push("--config", `model_reasoning_effort="${o.effort}"`);
    if (o.prompt) args.push("--", o.prompt);
    return args;
  },
};

export const cliAdapters: CliAdapter[] = [gemini, codex];
