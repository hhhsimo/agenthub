import fs from "node:fs";
import path from "node:path";
import { expandHome } from "./config.js";
import { IS_MAC, IS_WIN, isInside } from "./platform.js";
import { findProjectFor } from "./projects.js";
import * as mac from "./screenMac.js";
import { ApiError } from "./types.js";
import * as win from "./win32/screen.js";
import { tr } from "./i18n.js";

/** §7 bis — écran & lancement. Les contrôles communs sont ici ; le système est dans screenMac.ts et win32/screen.ts. */

export type Display = {
  id: number;
  name: string;
  main: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  scale: number;
};

export type ScreenWindow = {
  id: number;
  app: string;
  pid: number;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  displayId?: number;
};

export type AppInfo = { name: string; path: string; running: boolean };
export type ShotRequest = { display?: string; window?: number; maxWidth: number; quality: number; cursor: boolean };

export const SCREEN_SUPPORTED = IS_MAC || IS_WIN;

function os() {
  if (!SCREEN_SUPPORTED) throw new ApiError(501, "not_supported", tr`Écran et applis : macOS et Windows seulement`);
  return IS_WIN ? win : mac;
}

export const listDisplays = async (): Promise<Display[]> => os().listDisplays();
export const listWindows = async (appFilter?: string): Promise<ScreenWindow[]> => os().listWindows(appFilter);
export const listApps = async (): Promise<AppInfo[]> => os().listApps();

/* ---------- capture ---------- */

let inFlight = 0;
const MAX_PARALLEL = 2;

export type ShotOptions = { display?: string; window?: string; maxWidth?: string; quality?: string; cursor?: string };

function intParam(v: string | undefined, def: number, min: number, max: number, name: string): number {
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, "bad_request", tr`${name} doit être un entier entre ${min} et ${max}`);
  return n;
}

export async function screenshot(opts: ShotOptions): Promise<Buffer> {
  if (opts.display && opts.window) throw new ApiError(400, "bad_request", tr`display et window sont exclusifs`);
  const request: ShotRequest = {
    maxWidth: intParam(opts.maxWidth, 1600, 160, 4096, "maxWidth"),
    quality: intParam(opts.quality, 70, 1, 100, "quality"),
    cursor: opts.cursor === "1",
    ...(opts.window ? { window: intParam(opts.window, 0, 1, 2 ** 32, "window") } : {}),
    ...(opts.display ? { display: String(intParam(opts.display, 1, 0, 2 ** 32, "display")) } : {}),
  };
  if (inFlight >= MAX_PARALLEL) throw new ApiError(409, "conflict", tr`Trop de captures simultanées, réessaie`);
  inFlight++;
  try {
    return await os().capture(request);
  } finally {
    inFlight--;
  }
}

/* ---------- ouvrir ---------- */

async function findApp(nameOrPath: string): Promise<AppInfo> {
  const q = nameOrPath.trim();
  const apps = await listApps();
  // seulement une appli de la liste : jamais un chemin d'exécutable quelconque envoyé par un client
  const app = apps.find((a) => a.path === q.replace(/\/$/, "")) ?? apps.find((a) => a.name.toLowerCase() === q.toLowerCase());
  if (!app) throw new ApiError(404, "not_found", tr`Appli introuvable : ${q}`);
  return app;
}

export type OpenBody = { url?: unknown; app?: unknown; path?: unknown };

export async function openOnHost(body: OpenBody): Promise<void> {
  const given = (["url", "app", "path"] as const).filter((k) => body[k] !== undefined);
  if (given.length === 0) throw new ApiError(400, "bad_request", tr`Un champ requis : url, app ou path`);
  if (body.url !== undefined && given.length > 1) throw new ApiError(400, "bad_request", tr`url ne se combine pas avec app ou path`);

  if (body.url !== undefined) {
    let u: URL;
    try {
      u = new URL(String(body.url));
    } catch {
      throw new ApiError(400, "bad_request", tr`URL invalide`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new ApiError(400, "bad_request", tr`Seules les URL http(s) sont acceptées`);
    return os().openUrl(u.toString());
  }

  if (body.path === undefined) {
    const app = await findApp(String(body.app));
    return os().openPath(undefined, app.path);
  }

  const abs = path.resolve(expandHome(String(body.path)));
  if (!fs.existsSync(abs)) throw new ApiError(404, "not_found", tr`Chemin introuvable : ${abs}`);
  const project = findProjectFor(abs);
  if (!project) throw new ApiError(403, "project_not_allowed", tr`Chemin hors des projets configurés : ${abs}`);
  if (!isInside(fs.realpathSync(project.path), fs.realpathSync(abs))) throw new ApiError(403, "project_not_allowed", tr`Le chemin sort du projet : ${abs}`);
  if (body.app === undefined) return os().openPath(abs, undefined);
  const app = await findApp(String(body.app));
  return IS_WIN ? win.openPath(abs, app.path, app.name) : mac.openPath(abs, app.path);
}
