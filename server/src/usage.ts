import { enabledEngines } from "./cli/enabled.js";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { clientCount, emit, onEvent } from "./bus.js";
import { env } from "./config.js";
import { getSession } from "./store.js";
import type { ClaudeUsage, UsageWindow } from "./types.js";
import { tr } from "./i18n.js";

/**
 * §7 sexies (v0.9) — limites de l'abonnement Claude, comme `/usage` dans Claude Code.
 * Lecture : un Claude Code éphémère (aucun prompt envoyé, aucun quota consommé) → usage_EXPERIMENTAL…
 */

const CACHE_MS = 60_000;
const POLL_MS = 120_000;

let current: ClaudeUsage | undefined;
let inflight: Promise<ClaudeUsage> | undefined;

/* eslint-disable @typescript-eslint/no-explicit-any */
function cleanEnv(): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = { ...process.env, TMUX: undefined, TMUX_PANE: undefined, AGENT_HUB_SDK: "1" };
  for (const k of Object.keys(e)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDECODE") delete e[k];
  return e;
}

function labelFor(row: any): string {
  const model = row?.scope?.model?.display_name;
  const surface = row?.scope?.surface?.display_name;
  if (row.kind === "session") return "Session (5 h)";
  if (row.kind === "weekly_all") return tr`Semaine`;
  if (row.group === "weekly") return tr`Semaine · ${model ?? surface ?? row.kind}`;
  return row.label ?? model ?? surface ?? row.kind;
}

function fromLegacy(rl: any): UsageWindow[] {
  const out: UsageWindow[] = [];
  const add = (key: string, kind: string, group: string, label: string) => {
    const w = rl?.[key];
    if (w && typeof w.utilization === "number") out.push({ kind, group, label, percent: w.utilization, resetsAt: w.resets_at ?? undefined });
  };
  add("five_hour", "session", "session", "Session (5 h)");
  add("seven_day", "weekly_all", "weekly", tr`Semaine`);
  add("seven_day_opus", "weekly_scoped", "weekly", tr`Semaine · ${"Opus"}`);
  add("seven_day_sonnet", "weekly_scoped", "weekly", tr`Semaine · ${"Sonnet"}`);
  return out;
}

/** Claude Code éphémère (aucun prompt envoyé) pour interroger le compte : limites, modèles disponibles. */
export async function withClaudeProbe<T>(fn: (q: Query) => Promise<T>, timeoutMs = 20_000): Promise<T> {
  let release!: () => void;
  const idle = (async function* () {
    await new Promise<void>((r) => (release = r));
  })();
  const q = query({
    prompt: idle as AsyncIterable<never>,
    options: { cwd: env.dataDir, permissionMode: "default", env: cleanEnv(), pathToClaudeCodeExecutable: env.claudePath, settingSources: [] },
  });
  try {
    return await Promise.race([
      fn(q),
      new Promise<T>((_, rej) => setTimeout(() => rej(new Error(tr`délai dépassé (${timeoutMs / 1000} s)`)), timeoutMs)),
    ]);
  } finally {
    release?.();
    try {
      q.close();
    } catch {
      /* déjà fermé */
    }
  }
}

async function fetchUsage(): Promise<ClaudeUsage> {
  const fetchedAt = new Date().toISOString();
  try {
    const u: any = await withClaudeProbe((q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    const rl = u?.rate_limits;
    if (!u?.rate_limits_available || !rl) {
      return { available: false, plan: u?.subscription_type ?? undefined, windows: [], fetchedAt, error: tr`Limites non disponibles (pas de forfait claude.ai ?)` };
    }
    const windows: UsageWindow[] = Array.isArray(rl.limits)
      ? rl.limits
          .filter((r: any) => typeof r?.percent === "number")
          .map((r: any) => ({
            kind: String(r.kind),
            group: String(r.group ?? ""),
            label: labelFor(r),
            percent: r.percent,
            resetsAt: r.resets_at ?? undefined,
            severity: r.severity ?? undefined,
            active: typeof r.is_active === "boolean" ? r.is_active : undefined,
          }))
      : fromLegacy(rl);
    const ex = rl.extra_usage;
    const rows = rl.seven_day_breakdown?.rows;
    return {
      available: true,
      plan: u.subscription_type ?? undefined,
      windows: windows.length ? windows : fromLegacy(rl),
      ...(ex
        ? {
            extraUsage: {
              enabled: !!ex.is_enabled,
              usedCredits: ex.used_credits ?? undefined,
              monthlyLimit: ex.monthly_limit ?? undefined,
              currency: ex.currency ?? undefined,
            },
          }
        : {}),
      ...(Array.isArray(rows)
        ? { breakdown: rows.map((r: any) => ({ label: String(r.display_name ?? r.key), percent: Number(r.percent_of_limit ?? 0) })) }
        : {}),
      fetchedAt,
    };
  } catch (e) {
    return { available: false, windows: current?.windows ?? [], plan: current?.plan, fetchedAt, error: tr`Lecture impossible : ${(e as Error).message}` };
  }
}

/* ---------- v0.10 : prévision (rythme de la dernière heure) ---------- */

const history = new Map<string, { t: number; percent: number; resetsAt?: string }[]>();

function project(u: ClaudeUsage) {
  const now = Date.now();
  for (const w of u.windows) {
    const key = `${w.kind}|${w.label}`;
    let h = (history.get(key) ?? []).filter((x) => now - x.t < 70 * 60_000 && x.resetsAt === w.resetsAt && x.percent <= w.percent);
    h.push({ t: now, percent: w.percent, resetsAt: w.resetsAt });
    if (h.length > 60) h = h.slice(-60);
    history.set(key, h);
    const first = h[0];
    const spanH = (now - first.t) / 3600_000;
    if (h.length < 2 || spanH < 10 / 60) continue;
    const rate = (w.percent - first.percent) / spanH;
    w.ratePerHour = Math.round(rate * 10) / 10;
    if (rate <= 0 || w.percent >= 100) continue;
    const fullAt = now + ((100 - w.percent) / rate) * 3600_000;
    if (!w.resetsAt || fullAt < Date.parse(w.resetsAt)) w.projectedFullAt = new Date(fullAt).toISOString();
  }
}

function signature(u: ClaudeUsage) {
  return JSON.stringify([u.available, u.plan, u.windows.map((w) => [w.kind, w.percent, w.resetsAt, w.severity, w.active]), u.error]);
}

export async function getUsage(refresh = false): Promise<ClaudeUsage> {
  // Claude pas choisi : ne jamais le lancer pour lire ses limites.
  if (!enabledEngines().includes("claude")) return { available: false, windows: [], fetchedAt: new Date().toISOString() };
  if (!refresh && current && Date.now() - Date.parse(current.fetchedAt) < CACHE_MS) return current;
  if (!inflight) {
    inflight = fetchUsage()
      .then((u) => {
        const changed = !current || signature(current) !== signature(u);
        // Une erreur passagère ne remplace pas des valeurs valides récentes.
        if (!u.available && current?.available && Date.now() - Date.parse(current.fetchedAt) < 10 * 60_000) {
          return current;
        }
        project(u);
        current = u;
        if (changed) emit("usage.updated", { usage: u });
        return u;
      })
      .finally(() => (inflight = undefined));
  }
  return inflight;
}

let afterTurn: NodeJS.Timeout | undefined;
export function startUsageWatch() {
  // Hub connecté : toutes les 2 min ; sinon toutes les 10 min (pour que la prévision ait de l'historique).
  let ticks = 0;
  setInterval(() => {
    ticks++;
    if (clientCount() > 0 || ticks % 5 === 0) void getUsage(true);
  }, POLL_MS).unref();
  onEvent((type, data) => {
    if (type !== "session.status") return;
    const d = data as { sessionId: string; status: string; previous: string };
    if (d.previous !== "running" || d.status === "running") return;
    if ((getSession(d.sessionId)?.engine ?? "claude") !== "claude") return;
    if (afterTurn) clearTimeout(afterTurn);
    afterTurn = setTimeout(() => void getUsage(true), 5000);
  });
}
