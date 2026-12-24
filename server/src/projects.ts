import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { enabledEngines } from "./cli/enabled.js";
import { expandHome, loadConfig } from "./config.js";
import type { ProjectBase } from "./projectScan.js";
import { isInside } from "./platform.js";
import { ApiError } from "./types.js";
import { tr } from "./i18n.js";

export { slugify } from "./projectScan.js";
export type { ProjectBase } from "./projectScan.js";

/* ---------- liste des projets : calculée en arrière-plan (worker), servie depuis le cache ---------- */

const CACHE_MS = 30_000;
let cache: { at: number; key: string; list: ProjectBase[]; exactOnly: Set<string> } = { at: 0, key: "", list: [], exactOnly: new Set() };
let pending: Promise<void> | undefined;

function configKey() {
  const cfg = loadConfig();
  return { cfg, key: JSON.stringify([cfg.projects, cfg.projectRoots, cfg.engines]) };
}

/** Relance le scan (un seul à la fois). Ne bloque jamais la boucle d'événements. */
export function refreshProjects(): Promise<void> {
  if (pending) return pending;
  const { cfg, key } = configKey();
  pending = new Promise<void>((resolve) => {
    const worker = new Worker(new URL("./projectScanWorker.js", import.meta.url), {
      workerData: { projects: cfg.projects, projectRoots: cfg.projectRoots, engines: enabledEngines() },
    });
    worker.once("message", (r: { list: ProjectBase[]; exactOnly: string[] }) => {
      cache = { at: Date.now(), key, list: r.list, exactOnly: new Set(r.exactOnly) };
    });
    worker.once("error", (e: Error) => console.error(`[agent-hub] scan des projets : ${e.message}`));
    worker.once("exit", () => {
      pending = undefined;
      resolve();
    });
  });
  return pending;
}

/** Liste des projets (cache ; rafraîchie en arrière-plan toutes les 30 s ou si config.json change). */
export function listProjectBases(): ProjectBase[] {
  const { key } = configKey();
  if (key !== cache.key || Date.now() - cache.at > CACHE_MS) void refreshProjects();
  return cache.list;
}

/** Version qui attend un scan frais si la config a changé ou si aucun scan n'a encore abouti. */
export async function listProjectBasesFresh(maxWaitMs = 3000): Promise<ProjectBase[]> {
  if (configKey().key !== cache.key || cache.at === 0) {
    await Promise.race([refreshProjects(), new Promise((r) => setTimeout(r, maxWaitMs).unref())]);
  }
  return listProjectBases();
}

export function getProject(id: string): ProjectBase | undefined {
  return listProjectBases().find((p) => p.id === id);
}

/** Projet contenant `p` (le plus spécifique), ou undefined. */
export function findProjectFor(p: string): ProjectBase | undefined {
  const abs = path.resolve(expandHome(p));
  let best: ProjectBase | undefined;
  for (const proj of listProjectBases()) {
    const rel = path.relative(proj.path, abs);
    if (rel !== "" && cache.exactOnly.has(proj.path)) continue;
    if (isInside(proj.path, abs)) {
      if (!best || proj.path.length > best.path.length) best = proj;
    }
  }
  return best;
}

/** Valide un projectPath venant du hub. Retourne le chemin réel + le projet. */
export function resolveProjectPath(p: unknown): { cwd: string; project: ProjectBase } {
  if (typeof p !== "string" || !p.trim()) throw new ApiError(400, "bad_request", tr`projectPath manquant`);
  const abs = path.resolve(expandHome(p.trim()));
  const project = findProjectFor(abs);
  if (!project) throw new ApiError(403, "project_not_allowed", tr`Dossier hors des projets configurés : ${abs}`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new ApiError(404, "not_found", tr`Dossier introuvable : ${abs}`);
  }
  // Empêche de sortir du projet via un lien symbolique.
  const real = fs.realpathSync(abs);
  const realProject = fs.realpathSync(project.path);
  if (!isInside(realProject, real)) {
    throw new ApiError(403, "project_not_allowed", tr`Le chemin sort du projet : ${abs}`);
  }
  return { cwd: real, project };
}
