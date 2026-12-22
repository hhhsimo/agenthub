import os from "node:os";
import { clientCount, emit } from "./bus.js";
import { allSessions } from "./store.js";
import { memory } from "./system.js";
import { cancelWarmup, isWarming, lmStudioBase, warmupHermes } from "./hermes/engines.js";
import { HOST } from "./platform.js";
import { ApiError } from "./types.js";
import { tr } from "./i18n.js";

/** §7 octies (v0.11) — modèles chargés dans LM Studio : voir, éjecter, charger. */

export type LocalModel = {
  id: string;
  name: string;
  type: string;
  sizeBytes: number;
  params?: string;
  quantization?: string;
  format?: string;
  loaded: boolean;
  maxContextLength?: number;   // v0.13 : contexte maximal du modèle (défaut du chargement)
  instances: { id: string; contextLength?: number; ttlSeconds?: number }[];
  activeSessions: number;
  busy: boolean;
  warming?: boolean;
};

export type LocalModelsState = {
  running: boolean;
  reason?: string;
  memory: { totalBytes: number; usedBytes: number };
  loadedBytes: number;
  models: LocalModel[];
};

/* eslint-disable @typescript-eslint/no-explicit-any */
async function lm(pathname: string, init?: RequestInit, timeoutMs = 5000): Promise<any> {
  let r: Response;
  try {
    r = await fetch(`${lmStudioBase()}${pathname}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if ((e as Error).name === "TimeoutError") throw new ApiError(504, "internal", tr`LM Studio ne répond pas (délai dépassé)`);
    throw new ApiError(503, "internal", tr`LM Studio n'est pas lancé sur le ${HOST}`);
  }
  const text = await r.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text };
  }
  if (!r.ok) {
    const msg = typeof body?.error === "string" ? body.error : body?.error?.message ?? `HTTP ${r.status}`;
    const status = /memory|mémoire|insufficient|resources/i.test(msg) ? 507 : r.status === 404 ? 404 : r.status >= 500 ? 502 : 400;
    throw new ApiError(status, status === 404 ? "not_found" : status === 400 ? "bad_request" : "internal", `LM Studio : ${msg}`);
  }
  return body;
}

function sessionsOn(model: string) {
  const list = allSessions().filter((s) => s.engine === "hermes" && s.model === model && s.status !== "done");
  return { active: list.length, working: list.some((s) => s.status === "running" || s.status === "waiting_permission") };
}

export async function localModels(): Promise<LocalModelsState> {
  const mem = await memory();
  const base = { memory: { totalBytes: mem.totalBytes, usedBytes: mem.usedBytes } };
  let data: any;
  try {
    data = await lm("/api/v1/models");
  } catch (e) {
    return { running: false, reason: (e as Error).message, ...base, loadedBytes: 0, models: [] };
  }
  const models: LocalModel[] = ((data.models ?? []) as any[]).map((m) => {
    const id = String(m.key);
    const instances = ((m.loaded_instances ?? []) as any[]).map((i) => ({
      id: String(i.id),
      ...(typeof i.config?.context_length === "number" ? { contextLength: i.config.context_length } : {}),
      ...(typeof i.remaining_ttl_seconds === "number" ? { ttlSeconds: i.remaining_ttl_seconds } : {}),
    }));
    const s = sessionsOn(id);
    return {
      id,
      name: String(m.display_name ?? id),
      type: String(m.type ?? "llm"),
      sizeBytes: Number(m.size_bytes ?? 0),
      ...(m.params_string ? { params: String(m.params_string) } : {}),
      ...(m.quantization?.name ? { quantization: String(m.quantization.name) } : {}),
      ...(m.format ? { format: String(m.format) } : {}),
      loaded: instances.length > 0,
      ...(typeof m.max_context_length === "number" ? { maxContextLength: m.max_context_length } : {}),
      instances,
      activeSessions: s.active,
      busy: instances.length > 0 && s.working,
      ...(instances.length > 0 && isWarming(id) ? { warming: true } : {}),
    };
  });
  models.sort((a, b) => Number(b.loaded) - Number(a.loaded) || a.name.localeCompare(b.name));
  const loadedBytes = models.filter((m) => m.loaded).reduce((n, m) => n + m.sizeBytes * m.instances.length, 0);
  return { running: true, ...base, loadedBytes, models };
}

let lastSig = "";
function signature(st: LocalModelsState) {
  return JSON.stringify([st.running, st.models.filter((m) => m.loaded).map((m) => [m.id, m.instances.map((i) => i.id), m.busy, m.activeSessions])]);
}
async function publish(st?: LocalModelsState) {
  const state = st ?? (await localModels());
  lastSig = signature(state);
  emit("lmstudio.updated", state);
  return state;
}

export async function unloadModel(body: { model?: unknown; instanceId?: unknown; force?: unknown }) {
  if (typeof body.model !== "string" || !body.model) throw new ApiError(400, "bad_request", tr`model requis`);
  const st = await localModels();
  if (!st.running) throw new ApiError(503, "internal", st.reason ?? tr`LM Studio n'est pas lancé sur le ${HOST}`);
  const m = st.models.find((x) => x.id === body.model);
  if (!m?.loaded) throw new ApiError(404, "not_found", tr`Ce modèle n'est pas chargé`);
  if (m.busy && body.force !== true) {
    throw new ApiError(409, "conflict", tr`Une session Hermes utilise ce modèle en ce moment (force: true pour éjecter quand même)`);
  }
  cancelWarmup(m.id); // un préchauffage ne doit pas empêcher d'éjecter
  const targets = typeof body.instanceId === "string" && body.instanceId ? [body.instanceId] : m.instances.map((i) => i.id);
  const unloaded: string[] = [];
  for (const id of targets) {
    await lm("/api/v1/models/unload", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instance_id: id }) });
    unloaded.push(id);
  }
  return { ok: true, unloaded, state: await publish() };
}

/** Hermes a besoin d'au moins 64 000 tokens : on ne descend pas en dessous en cas de manque de mémoire. */
const MIN_AUTO_CONTEXT = 65_536;

/**
 * v0.13 — charge un modèle. Sans contextLength : au maximum du modèle, puis 131 072, 65 536 si LM Studio
 * refuse faute de mémoire. Avec contextLength : exactement cette taille (507 si elle ne tient pas).
 */
async function loadAtBestContext(m: LocalModel, wanted?: number): Promise<{ contextLength?: number; reduced: boolean }> {
  const max = m.maxContextLength;
  const ladder = wanted
    ? [max ? Math.min(wanted, max) : wanted]
    : max
      ? [max, ...[131_072, MIN_AUTO_CONTEXT].filter((c) => c < max)]
      : [undefined];
  let lastErr: unknown;
  for (const ctx of ladder) {
    try {
      await lm(
        "/api/v1/models/load",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: m.id, ...(ctx ? { context_length: ctx } : {}) }),
        },
        300_000,
      );
      return { contextLength: ctx, reduced: !wanted && ctx !== ladder[0] };
    } catch (e) {
      lastErr = e;
      if (!(e instanceof ApiError) || e.status !== 507) throw e;
    }
  }
  throw lastErr;
}

export async function loadModel(body: { model?: unknown; contextLength?: unknown }) {
  if (typeof body.model !== "string" || !body.model) throw new ApiError(400, "bad_request", tr`model requis`);
  const st = await localModels();
  if (!st.running) throw new ApiError(503, "internal", st.reason ?? tr`LM Studio n'est pas lancé sur le ${HOST}`);
  const m = st.models.find((x) => x.id === body.model);
  if (!m) throw new ApiError(400, "bad_request", tr`Modèle inconnu de LM Studio : ${body.model}`);
  if (m.loaded) throw new ApiError(409, "conflict", tr`Ce modèle est déjà chargé`);
  const ctx = Number(body.contextLength);
  const r = await loadAtBestContext(m, Number.isFinite(ctx) && ctx >= 2048 ? Math.round(ctx) : undefined);
  const state = await publish();
  // Modèle de chat : préparer tout de suite le cache de Hermes.
  if (m.type !== "embedding") warmupHermes(m.id, os.homedir());
  return { ok: true, state, ...(r.contextLength ? { contextLength: r.contextLength } : {}), ...(r.reduced ? { reduced: true } : {}) };
}

const ensuring = new Map<string, Promise<boolean>>();
/**
 * v0.13 — avant que Hermes utilise un modèle : s'il n'est pas chargé, le charger au contexte maximal
 * (Hermes, lui, le chargerait à 64 000 seulement ; scripts/hermes-acp-lite.py l'en empêche).
 * Sans effet si déjà chargé ou si LM Studio est injoignable (Hermes signalera l'erreur).
 */
export function ensureModelLoaded(model: string): Promise<boolean> {
  const cur = ensuring.get(model);
  if (cur) return cur;
  const p = (async () => {
    const st = await localModels();
    const m = st.models.find((x) => x.id === model);
    if (!st.running || !m || m.loaded) return false;
    await loadAtBestContext(m);
    await publish();
    return true;
  })().finally(() => ensuring.delete(model));
  ensuring.set(model, p);
  return p;
}

/** Changements faits directement dans LM Studio (ou éjection automatique) → lmstudio.updated. */
export function startLmStudioWatch() {
  setInterval(async () => {
    if (clientCount() === 0) return;
    try {
      const st = await localModels();
      if (signature(st) !== lastSig) await publish(st);
    } catch {
      /* ignoré */
    }
  }, 15_000).unref();
}
