import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IS_WIN, isInside } from "./platform.js";
import { fileURLToPath } from "node:url";
import { codexRollouts, rolloutMeta } from "./codex/rollouts.js";
import type { Project } from "./types.js";

/**
 * Découverte des projets (§1.1 v0.6). Synchrone et sans dépendance au serveur : exécutée dans un
 * worker (projectScanWorker.ts) pour qu'une fenêtre d'autorisation macOS (accès à Documents…) ne fige
 * jamais le serveur.
 */

export type ProjectBase = Omit<Project, "activeSessions">;
export type ScanConfig = { projects: { path: string; name?: string }[]; projectRoots: string[]; engines?: string[] };

export function slugify(name: string): string {
  return (
    name
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "project"
  );
}

function gitBranch(dir: string): string | undefined {
  try {
    const head = fs.readFileSync(path.join(dir, ".git", "HEAD"), "utf8").trim();
    const m = head.match(/^ref: refs\/heads\/(.+)$/);
    return m ? m[1] : head.slice(0, 7);
  } catch {
    return undefined;
  }
}

/* ---------- découverte des projets (v0.6 : tous les dossiers des projectRoots) ---------- */

const MARKERS = ["package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "Package.swift", "go.mod", "CLAUDE.md", "README.md", "index.html"];
const MEDIA = /\.(png|jpe?g|gif|webp|heic|svg|ico|bmp|tiff?|mp4|mov|m4v|webm|avi|mkv|mp3|wav|m4a|aac|flac|ogg|pdf|zip|rar|7z|tar|gz|dmg)$/i;

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Conversations Claude Code d'un dossier : nombre + date de la plus récente. */
function claudeStats(dir: string): { count: number; last?: number } {
  const tdir = path.join(os.homedir(), ".claude", "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"));
  let count = 0;
  let last: number | undefined;
  for (const d of safeReaddir(tdir)) {
    if (!d.isFile() || !d.name.endsWith(".jsonl")) continue;
    count++;
    try {
      const m = fs.statSync(path.join(tdir, d.name)).mtimeMs;
      if (!last || m > last) last = m;
    } catch {
      /* supprimé entre-temps */
    }
  }
  if (!last) {
    // Transcripts purgés (~30 j) : la mémoire du projet donne quand même une date d'utilisation.
    for (const d of safeReaddir(path.join(tdir, "memory"))) {
      try {
        const m = fs.statSync(path.join(tdir, "memory", d.name)).mtimeMs;
        if (!last || m > last) last = m;
      } catch {
        /* ignoré */
      }
    }
  }
  return { count, last };
}

type AgentUse = { count: number; last: number };
type AgentHistory = Map<string, { gemini?: AgentUse; codex?: AgentUse }>;

/**
 * v0.17 — Dossiers où Gemini (agy, app Antigravity) et Codex ont travaillé. Un dossier où l'un d'eux a tourné est un
 * projet, exactement comme pour Claude Code.
 */
function agentHistory(engines: string[]): AgentHistory {
  const out: AgentHistory = new Map();
  const add = (dir: unknown, engine: "gemini" | "codex", at: number, conversations = 1) => {
    if (typeof dir !== "string" || !path.isAbsolute(dir)) return;
    const abs = path.resolve(dir);
    const e = out.get(abs) ?? {};
    const u = e[engine] ?? { count: 0, last: 0 };
    e[engine] = { count: u.count + conversations, last: Math.max(u.last, at || 0) };
    out.set(abs, e);
  };
  const json = (f: string): any => {
    try {
      return JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {
      return undefined;
    }
  };
  const fromUri = (u: unknown) => {
    try {
      return typeof u === "string" && u.startsWith("file://") ? fileURLToPath(u) : undefined;
    } catch {
      return undefined;
    }
  };
  const g = path.join(os.homedir(), ".gemini");
  if (engines.includes("gemini")) for (const c of Object.values(json(path.join(g, "antigravity-cli", "cache", "conversation_metadata.json"))?.conversations ?? {}) as any[]) {
    for (const u of c?.summary?.WorkspaceURIs ?? []) add(fromUri(u), "gemini", Date.parse(c.summary.UpdatedAt));
  }
  // Projets ouverts dans l'app Antigravity : le dossier est connu, pas le nombre de conversations.
  if (engines.includes("gemini")) for (const d of safeReaddir(path.join(g, "config", "projects"))) {
    const f = path.join(g, "config", "projects", d.name);
    if (!d.name.endsWith(".json")) continue;
    for (const r of json(f)?.projectResources?.resources ?? []) {
      try {
        add(fromUri(r?.folderUri), "gemini", fs.statSync(f).mtimeMs, 0);
      } catch {
        /* supprimé entre-temps */
      }
    }
  }
  if (engines.includes("codex")) for (const r of codexRollouts()) {
    const meta = rolloutMeta(r.file);
    if (meta) add(meta.cwd, "codex", r.mtimeMs);
  }
  return out;
}

let agents: AgentHistory = new Map(); // relu à chaque scan

type DirInfo = {
  entries: fs.Dirent[];
  git: boolean;
  isProjectLike: boolean; // marqueur de projet présent
  mediaOnly: boolean; // vide ou uniquement des médias
  claude: { count: number; last?: number };
};

function inspect(dir: string): DirInfo {
  const entries = safeReaddir(dir).filter((d) => !d.name.startsWith(".") || d.name === ".git");
  const names = new Set(entries.map((d) => d.name));
  const git = names.has(".git");
  const isProjectLike = git || MARKERS.some((m) => names.has(m)) || entries.some((d) => d.name.endsWith(".xcodeproj"));
  const visible = entries.filter((d) => d.name !== ".git");
  const mediaOnly = visible.every((d) => d.isFile() && MEDIA.test(d.name));
  return { entries, git, isProjectLike, mediaOnly, claude: claudeStats(dir) };
}

function detectStack(names: Set<string>, entries: fs.Dirent[]): string[] {
  const stack: string[] = [];
  if (names.has("package.json")) stack.push("node");
  if (names.has("pyproject.toml") || names.has("requirements.txt") || entries.some((d) => d.name.endsWith(".py"))) stack.push("python");
  if (names.has("Cargo.toml")) stack.push("rust");
  if (names.has("Package.swift") || entries.some((d) => d.name.endsWith(".xcodeproj"))) stack.push("swift");
  if (names.has("go.mod")) stack.push("go");
  if (!names.has("package.json") && (names.has("index.html") || entries.some((d) => d.name.endsWith(".html")))) stack.push("web");
  return stack;
}

function describe(dir: string, info: DirInfo, name: string, group?: string): Omit<ProjectBase, "id"> {
  const names = new Set(info.entries.map((d) => d.name));
  let lastMod = 0;
  for (const d of info.entries) {
    if (d.name === "node_modules") continue;
    try {
      const m = fs.statSync(path.join(dir, d.name)).mtimeMs;
      if (m > lastMod) lastMod = m;
    } catch {
      /* lien cassé */
    }
  }
  if (info.git) {
    for (const f of ["index", "HEAD", "FETCH_HEAD"]) {
      try {
        lastMod = Math.max(lastMod, fs.statSync(path.join(dir, ".git", f)).mtimeMs);
      } catch {
        /* absent */
      }
    }
  }
  const used = agents.get(dir) ?? {};
  const list = (["claude", "gemini", "codex"] as const)
    .map((engine) => ({ engine, use: engine === "claude" ? { count: info.claude.count, last: info.claude.last ?? 0 } : used[engine] }))
    .filter((x) => x.use && (x.use.count > 0 || x.use.last > 0))
    .map(({ engine, use }) => ({ engine, conversations: use!.count, ...(use!.last ? { lastAt: new Date(use!.last).toISOString() } : {}) }));
  const last = Math.max(lastMod, info.claude.last ?? 0, used.gemini?.last ?? 0, used.codex?.last ?? 0);
  const stack = detectStack(names, info.entries);
  return {
    name,
    path: dir,
    exists: true,
    gitBranch: info.git ? gitBranch(dir) : undefined,
    git: info.git,
    ...(group ? { group } : {}),
    ...(last ? { lastActivityAt: new Date(last).toISOString() } : {}),
    ...(info.claude.last ? { lastClaudeAt: new Date(info.claude.last).toISOString() } : {}),
    claudeConversations: info.claude.count,
    ...(list.length ? { agents: list } : {}),
    ...(stack.length ? { stack } : {}),
    hasClaudeMd: names.has("CLAUDE.md"),
  };
}

/** Dossiers où Claude Code a déjà tourné : ~/.claude.json (projects) + cwd des transcripts de ~/.claude/projects. */
function agentHistoryDirs(): string[] {
  const dirs = new Set<string>();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8"));
    for (const k of Object.keys(cfg?.projects ?? {})) if (path.isAbsolute(k)) dirs.add(k);
  } catch {
    /* absent ou illisible */
  }
  const root = path.join(os.homedir(), ".claude", "projects");
  for (const d of safeReaddir(root)) {
    if (!d.isDirectory()) continue;
    const files = safeReaddir(path.join(root, d.name))
      .filter((f) => f.isFile() && f.name.endsWith(".jsonl"))
      .map((f) => path.join(root, d.name, f.name));
    for (const f of files.slice(0, 3)) {
      const cwd = firstCwd(f);
      if (cwd) {
        dirs.add(cwd);
        break;
      }
    }
  }
  for (const d of agents.keys()) dirs.add(d);
  const tmp = IS_WIN ? [os.tmpdir(), "C:\\Windows\\Temp"] : [os.tmpdir(), "/tmp", "/private/tmp", "/private/var/folders", "/var/folders"];
  return [...dirs].filter((d) => !/[\\/]\.claude[\\/]worktrees[\\/]/.test(d) && !tmp.some((t) => isInside(t, d)));
}

/** Champ cwd des premières lignes d'un transcript. */
function firstCwd(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(32 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const m = buf.subarray(0, n).toString("utf8").match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    return m ? JSON.parse(`"${m[1]}"`) : undefined;
  } catch {
    return undefined;
  }
}


/**
 * Liste des projets : entrées explicites de la config + tous les sous-dossiers des projectRoots
 * (git ou non ; groupes descendus d'un niveau). Ids uniques, triés par activité récente. Cache 30 s.
 */
export function scanProjects(cfg: ScanConfig): { list: ProjectBase[]; exactOnly: string[] } {
  agents = agentHistory(cfg.engines ?? []);
  const exactOnly = new Set<string>();
  const seen = new Set<string>();
  const found: Omit<ProjectBase, "id">[] = [];
  const addDir = (dir: string, name: string, group?: string, info = inspect(dir)) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    found.push(describe(dir, info, name, group));
  };
  for (const p of cfg.projects) {
    const abs = path.resolve(p.path);
    const name = p.name ?? path.basename(abs);
    if (!fs.existsSync(abs)) {
      if (!seen.has(abs)) found.push({ name, path: abs, exists: false });
      seen.add(abs);
    } else addDir(abs, name);
  }
  // Historique Claude Code (prioritaire sur le scan du Bureau pour les noms).
  const roots = cfg.projectRoots.map((r) => path.resolve(r));
  const missing: string[] = [];
  for (const dir of agentHistoryDirs()) {
    const abs = path.resolve(dir);
    if (abs === os.homedir() || roots.some((r) => r.startsWith(abs + path.sep))) exactOnly.add(abs);
    const exists = fs.existsSync(abs);
    const info = exists ? inspect(abs) : undefined;
    // Disparu, ou vidé (contenu déplacé) sans conversation : traité comme un ancien chemin.
    if (!info || (info.entries.length === 0 && info.claude.count === 0 && !agents.has(abs))) {
      missing.push(abs);
      continue;
    }
    const groupDir = path.dirname(abs);
    const group = roots.includes(path.dirname(groupDir)) && !inspect(groupDir).isProjectLike ? path.basename(groupDir).trim() : undefined;
    addDir(abs, abs === os.homedir() ? "~" : path.basename(abs).trim(), group, info);
  }
  for (const root of cfg.projectRoots) {
    for (const d of safeReaddir(root)) {
      if (!d.isDirectory() || d.name.startsWith(".") || d.name.endsWith(".app")) continue;
      const full = path.join(root, d.name);
      const info = inspect(full);
      const hasClaude = info.claude.count > 0;
      if (!hasClaude && info.mediaOnly) continue; // vide, captures, vidéos…
      if (!info.isProjectLike && !hasClaude) {
        // Groupe ? (≥ 2 sous-dossiers dont au moins un projet) → on liste ses sous-dossiers.
        const subdirs = info.entries.filter((s) => s.isDirectory() && !s.name.startsWith(".") && !s.name.endsWith(".app"));
        const subInfos = subdirs.map((s) => ({ s, path: path.join(full, s.name), info: inspect(path.join(full, s.name)) }));
        if (subdirs.length >= 2 && subInfos.some((x) => x.info.isProjectLike || x.info.claude.count > 0)) {
          for (const x of subInfos) {
            if (x.info.mediaOnly && x.info.claude.count === 0) continue;
            addDir(x.path, x.s.name.trim(), d.name.trim(), x.info);
          }
          continue;
        }
      }
      addDir(full, d.name.trim(), undefined, info);
    }
  }
  // Dossiers disparus : ignorés s'ils ont juste été déplacés (même nom ailleurs), sinon exists: false.
  const names = new Set(found.map((f) => slugify(f.name)));
  for (const abs of missing) {
    const name = path.basename(abs).trim();
    if (seen.has(abs) || names.has(slugify(name))) continue;
    seen.add(abs);
    found.push({ name, path: abs, exists: false });
  }
  // Ids attribués dans l'ordre des chemins (stable), puis tri par activité récente.
  const ids = new Map<string, number>();
  const list = [...found]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((e) => {
      let id = slugify(e.group ? `${e.group}-${e.name}` : e.name);
      const n = ids.get(id) ?? 0;
      ids.set(id, n + 1);
      if (n > 0) id = `${id}-${n + 1}`;
      return { id, ...e };
    })
    // Dernière utilisation d'un agent (Claude, Gemini, Codex) d'abord, puis activité des fichiers.
    .sort((a, b) => lastUse(b).localeCompare(lastUse(a)) || (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "") || a.name.localeCompare(b.name));
  return { list, exactOnly: [...exactOnly] };
}

const lastUse = (p: { agents?: { lastAt?: string }[] }) => (p.agents ?? []).reduce((m, a) => ((a.lastAt ?? "") > m ? a.lastAt! : m), "");
