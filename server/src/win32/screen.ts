import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppInfo, Display, ScreenWindow, ShotRequest } from "../screen.js";
import { ApiError } from "../types.js";
import { asList, screenHelper } from "./helper.js";
import { tr } from "../i18n.js";

/** Écrans, fenêtres, captures et applis sous Windows (scripts/win-helper.ps1). Interface commune : screen.ts. */

const locked = () => tr`Windows refuse la capture : la session est verrouillée ou aucun écran n'est actif. Déverrouille le PC (ou utilise le bureau à distance).`;

const asApi = (e: unknown) => (e instanceof ApiError ? e : new ApiError(500, "internal", (e as Error).message));

export async function listDisplays(): Promise<Display[]> {
  const list = asList(await screenHelper.call<Display[]>("displays").catch((e) => Promise.reject(asApi(e))));
  return list.map((d) => ({ ...d, name: d.name || tr`Écran ${d.id}` }));
}

type RawWindow = { id: number; app: string; pid: number; title: string; x: number; y: number; width: number; height: number };
/** Fenêtres du système, toujours présentes et sans intérêt. */
const SYSTEM_TITLES = new Set(["Program Manager"]);

export async function listWindows(appFilter?: string): Promise<ScreenWindow[]> {
  const [wins, displays] = await Promise.all([screenHelper.call<RawWindow[]>("windows").catch((e) => Promise.reject(asApi(e))), listDisplays()]);
  const f = appFilter?.trim().toLowerCase();
  return asList(wins)
    .filter((w) => w.width >= 80 && w.height >= 80 && !SYSTEM_TITLES.has(w.title))
    .filter((w) => !f || w.app.toLowerCase().includes(f))
    .map((w) => {
      const cx = w.x + w.width / 2;
      const cy = w.y + w.height / 2;
      const d = displays.find((d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height);
      return { id: w.id, app: w.app, pid: w.pid, title: w.title, bounds: { x: w.x, y: w.y, width: w.width, height: w.height }, ...(d ? { displayId: d.id } : {}) };
    });
}

export async function capture(r: ShotRequest): Promise<Buffer> {
  const out = path.join(os.tmpdir(), `agent-hub-shot-${randomUUID()}.jpg`);
  try {
    const target = r.window !== undefined ? { window: r.window } : { display: r.display ? Number(r.display) : ((await listDisplays())[0]?.id ?? 1) };
    await screenHelper.call("shot", { ...target, maxWidth: r.maxWidth, quality: r.quality, cursor: r.cursor, out });
    return fs.readFileSync(out);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const msg = (e as Error).message;
    if (/window_gone/.test(msg)) throw new ApiError(404, "not_found", tr`Fenêtre inconnue ou fermée`);
    if (/display_gone/.test(msg)) throw new ApiError(404, "not_found", tr`Écran inconnu`);
    // CopyFromScreen échoue (message traduit par Windows) quand la session est verrouillée ou sans bureau.
    if (/CopyFromScreen/.test(msg)) throw new ApiError(403, "permission_required", locked());
    throw new ApiError(500, "internal", tr`Capture impossible : ${msg}`);
  } finally {
    fs.rmSync(out, { force: true });
  }
}

let apps: { at: number; list: Promise<{ name: string; path: string }[]> } | undefined;
function installedApps() {
  if (!apps || Date.now() - apps.at > 5 * 60_000) {
    const list = screenHelper.call<{ name: string; path: string }[]>("apps", {}, 30_000).then((l) => {
      const seen = new Map<string, { name: string; path: string }>();
      for (const a of asList(l)) if (!seen.has(a.name.toLowerCase())) seen.set(a.name.toLowerCase(), a);
      return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, "fr"));
    });
    apps = { at: Date.now(), list };
    list.catch(() => (apps = undefined));
  }
  return apps.list;
}

export async function listApps(): Promise<AppInfo[]> {
  const [list, names] = await Promise.all([
    installedApps().catch((e) => Promise.reject(asApi(e))),
    screenHelper.call<string[]>("running").catch(() => [] as string[]),
  ]);
  const running = new Set(asList(names));
  return list.map((a) => {
    const exe = a.path.match(/([^\\/]+)\.exe$/i)?.[1]?.toLowerCase();
    return { ...a, running: running.has(a.name.toLowerCase()) || (!!exe && running.has(exe)) };
  });
}

export async function openUrl(url: string): Promise<void> {
  await screenHelper.call("open", { target: url }).catch((e) => Promise.reject(asApi(e)));
}

/** Éditeurs capables d'ouvrir un dossier : les applis du menu Démarrer, elles, ne prennent pas d'argument. */
const EDITORS: Record<string, string[]> = {
  "visual studio code": ["Microsoft VS Code\\Code.exe"],
  cursor: ["cursor\\Cursor.exe"],
  windsurf: ["Windsurf\\Windsurf.exe"],
};

function editorExe(name: string): string | undefined {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const roots = [path.join(local, "Programs"), process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter((x): x is string => !!x);
  return (EDITORS[name.toLowerCase()] ?? []).flatMap((rel) => roots.map((r) => path.join(r, rel))).find((f) => fs.existsSync(f));
}

export async function openPath(target: string | undefined, app: string | undefined, appName?: string): Promise<void> {
  if (!target) {
    await screenHelper.call("open", { target: app }).catch((e) => Promise.reject(asApi(e)));
    return;
  }
  let exe = path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe");
  if (app) {
    const found = editorExe(appName ?? "");
    if (!found) throw new ApiError(501, "not_supported", tr`Ouvrir un dossier avec « ${appName} » n'est pas possible sous Windows`);
    exe = found;
  }
  // un argument passé tel quel (pas de shell) ; explorer.exe renvoie toujours 1 : code de sortie ignoré
  await new Promise<void>((resolve, reject) => {
    const p = spawn(exe, [target], { detached: true, stdio: "ignore" });
    p.on("error", (e) => reject(asApi(e)));
    p.on("spawn", () => (p.unref(), resolve()));
  });
}
