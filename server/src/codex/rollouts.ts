import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Historiques de Codex sur le disque. Sans dépendance au serveur : utilisé aussi par le scan des projets (worker). */

export const CODEX_DIR = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");

export type Rollout = { id: string; file: string; mtimeMs: number };

function readdir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Historiques Codex, dossiers par jour ; `days` : seulement les N derniers jours présents. */
export function codexRollouts(days = Infinity): Rollout[] {
  const root = path.join(CODEX_DIR, "sessions");
  const dirs = readdir(root)
    .filter((y) => /^\d{4}$/.test(y))
    .flatMap((y) => readdir(path.join(root, y)).flatMap((m) => readdir(path.join(root, y, m)).map((d) => path.join(root, y, m, d))))
    .sort()
    .reverse();
  const out: Rollout[] = [];
  for (const dir of dirs.slice(0, days)) {
    for (const n of readdir(dir)) {
      const id = n.match(/^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/)?.[1];
      if (!id) continue;
      try {
        out.push({ id, file: path.join(dir, n), mtimeMs: fs.statSync(path.join(dir, n)).mtimeMs });
      } catch {
        /* supprimé entre-temps */
      }
    }
  }
  return out;
}

const metas = new Map<string, { cwd: string; startedAt: number; interactive: boolean } | null>();

/** Première ligne (session_meta) : dossier, début, session de terminal ou non. Lue une fois par fichier. */
export function rolloutMeta(file: string) {
  const cached = metas.get(file);
  if (cached !== undefined) return cached;
  let meta: { cwd: string; startedAt: number; interactive: boolean } | null = null;
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, n).toString("utf8");
    const field = (k: string) => {
      const m = head.match(new RegExp(`"${k}":("(?:[^"\\\\]|\\\\.)*")`));
      return m ? (JSON.parse(m[1]) as string) : "";
    };
    const payload = head.indexOf('"payload"');
    const started = head.slice(payload).match(/"timestamp":"([^"]+)"/)?.[1];
    if (!n) return null; // fichier tout juste créé
    if (field("cwd")) meta = { cwd: field("cwd"), startedAt: Date.parse(started ?? "") || 0, interactive: field("originator") !== "codex_exec" };
  } catch {
    return null;
  }
  metas.set(file, meta);
  return meta;
}

const files = new Map<string, string>();
export function codexTranscriptFile(id: string): string | undefined {
  const known = files.get(id);
  if (known && fs.existsSync(known)) return known;
  const f = codexRollouts().find((r) => r.id === id)?.file;
  if (f) files.set(id, f);
  return f;
}
