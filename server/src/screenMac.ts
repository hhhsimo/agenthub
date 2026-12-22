import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppInfo, Display, ScreenWindow, ShotRequest } from "./screen.js";
import { ApiError } from "./types.js";
import { tr } from "./i18n.js";

const run = promisify(execFile);

/** Écrans, fenêtres, captures et applis sous macOS (JXA, screencapture, sips). Interface commune : screen.ts. */

/* ---------- JXA (JavaScript for Automation) : accès AppKit / CoreGraphics sans rien compiler ---------- */

async function jxa<T>(script: string): Promise<T> {
  const { stdout } = await run("osascript", ["-l", "JavaScript", "-e", script], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout.trim() || "null") as T;
}

/** Petit cache pour éviter de relancer osascript (~100 ms) à chaque requête. */
function cached<T>(ttlMs: number, fn: () => Promise<T>): () => Promise<T> {
  let at = 0;
  let value: Promise<T> | undefined;
  return () => {
    if (!value || Date.now() - at > ttlMs) {
      at = Date.now();
      value = fn();
      value.catch(() => (value = undefined));
    }
    return value;
  };
}

/* ---------- écrans ---------- */

type RawDisplay = Display & { index: number; cocoaY: number };

const rawDisplays = cached(5000, () =>
  jxa<RawDisplay[]>(`
ObjC.import("AppKit");
const scr = $.NSScreen.screens, out = [];
const mainH = scr.objectAtIndex(0).frame.size.height;
for (let i = 0; i < scr.count; i++) {
  const s = scr.objectAtIndex(i), f = s.frame, k = s.backingScaleFactor;
  out.push({ index: i + 1, id: ObjC.unwrap(s.deviceDescription.objectForKey("NSScreenNumber")),
    name: ObjC.unwrap(s.localizedName) || ("Écran " + (i + 1)), main: i === 0,
    x: f.origin.x, cocoaY: f.origin.y, y: mainH - f.origin.y - f.size.height,
    width: f.size.width, height: f.size.height, pixelWidth: Math.round(f.size.width * k), pixelHeight: Math.round(f.size.height * k), scale: k });
}
JSON.stringify(out)`),
);

export async function listDisplays(): Promise<Display[]> {
  return (await rawDisplays()).map(({ index: _i, cocoaY: _c, ...d }) => d);
}

/* ---------- fenêtres ---------- */

const SYSTEM_OWNERS = new Set(["Window Server", "Dock", "SystemUIServer", "Control Center", "Centre de contrôle", "Notification Center", "Centre de notifications"]);

const rawWindows = cached(800, () =>
  jxa<{ id: number; app: string; pid: number; title?: string; layer: number; b: { X: number; Y: number; Width: number; Height: number } }[]>(`
ObjC.import("CoreGraphics");
const l = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0))) || [];
JSON.stringify(l.map(w => ({ id: w.kCGWindowNumber, app: w.kCGWindowOwnerName || "", pid: w.kCGWindowOwnerPID, title: w.kCGWindowName || "", layer: w.kCGWindowLayer, b: w.kCGWindowBounds })))`),
);

export async function listWindows(appFilter?: string): Promise<ScreenWindow[]> {
  const [wins, displays] = await Promise.all([rawWindows(), listDisplays()]);
  const f = appFilter?.trim().toLowerCase();
  return wins
    .filter((w) => w.layer === 0 && w.b && w.b.Width >= 80 && w.b.Height >= 80 && !SYSTEM_OWNERS.has(w.app))
    .filter((w) => !f || w.app.toLowerCase().includes(f))
    .map((w) => {
      const cx = w.b.X + w.b.Width / 2;
      const cy = w.b.Y + w.b.Height / 2;
      const d = displays.find((d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height);
      return {
        id: w.id,
        app: w.app,
        pid: w.pid,
        title: w.title ?? "",
        bounds: { x: w.b.X, y: w.b.Y, width: w.b.Width, height: w.b.Height },
        ...(d ? { displayId: d.id } : {}),
      };
    });
}

/* ---------- autorisation "Enregistrement de l'écran" ---------- */

const permissionMessage = () =>
  tr`macOS n'autorise pas la capture d'écran pour le serveur : Réglages Système → Confidentialité et sécurité → Enregistrement de l'écran, cocher l'appli qui lance le serveur (Terminal, ou node si lancé par launchd), puis relancer le serveur.`;

/** screencapture sans autorisation : échec "could not create image…" (ou fichier vide). */
function isPermissionError(stderr: string): boolean {
  return /could not create image|not permitted|permission|denied/i.test(stderr);
}

/* ---------- capture ---------- */

/** JPEG d'un écran ou d'une fenêtre. */
export async function capture(r: ShotRequest): Promise<Buffer> {
  const args = ["-x", "-t", "jpg"];
  if (r.cursor) args.push("-C");
  if (r.window !== undefined) {
    if (!(await listWindows()).some((w) => w.id === r.window)) throw new ApiError(404, "not_found", tr`Fenêtre inconnue ou fermée`);
    args.push("-o", "-l", String(r.window));
  } else {
    const displays = await rawDisplays();
    const d = r.display ? displays.find((x) => String(x.id) === r.display) : displays[0];
    if (!d) throw new ApiError(404, "not_found", tr`Écran inconnu`);
    args.push("-D", String(d.index));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-shot-"));
  try {
    const raw = path.join(dir, "raw.jpg");
    const out = path.join(dir, "out.jpg");
    try {
      await run("screencapture", [...args, raw], { timeout: 15_000 });
    } catch (e) {
      const stderr = (e as { stderr?: string }).stderr?.trim() ?? "";
      if (isPermissionError(stderr)) throw new ApiError(403, "permission_required", permissionMessage());
      throw new ApiError(500, "internal", tr`screencapture a échoué : ${stderr || (e as Error).message}`);
    }
    if (!fs.existsSync(raw) || fs.statSync(raw).size === 0) {
      if (r.window !== undefined) throw new ApiError(404, "not_found", tr`Rien à capturer (fenêtre fermée ou masquée ?)`);
      throw new ApiError(403, "permission_required", permissionMessage());
    }
    const { stdout } = await run("sips", ["-g", "pixelWidth", raw]);
    const width = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
    const sipsArgs = ["-s", "format", "jpeg", "-s", "formatOptions", String(r.quality)];
    if (width > r.maxWidth) sipsArgs.push("--resampleWidth", String(r.maxWidth));
    await run("sips", [...sipsArgs, raw, "--out", out], { timeout: 15_000 });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------- applis & ouverture ---------- */

const APP_DIRS = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", path.join(os.homedir(), "Applications")];

const runningApps = cached(2000, () =>
  jxa<string[]>(`
ObjC.import("AppKit");
const a = $.NSWorkspace.sharedWorkspace.runningApplications, out = [];
for (let i = 0; i < a.count; i++) { const u = a.objectAtIndex(i).bundleURL; if (u && !u.isNil()) out.push(ObjC.unwrap(u.path)); }
JSON.stringify(out)`),
);

function installedApps(): { name: string; path: string }[] {
  const seen = new Map<string, { name: string; path: string }>();
  for (const dir of APP_DIRS) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".app")) continue;
      const name = n.slice(0, -4);
      if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), { name, path: path.join(dir, n) });
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

export async function listApps(): Promise<AppInfo[]> {
  let running = new Set<string>();
  try {
    running = new Set(await runningApps());
  } catch {
    /* ignoré */
  }
  return installedApps().map((a) => ({ ...a, running: running.has(a.path) }));
}

export async function openUrl(url: string): Promise<void> {
  await run("open", [url]);
}

/** Ouvre une appli (chemin du .app), avec ou sans fichier/dossier ; sans appli : Finder ou l'appli par défaut. */
export async function openPath(target: string | undefined, app: string | undefined): Promise<void> {
  await run("open", [...(app ? ["-a", app] : []), ...(target ? [target] : [])]);
}
