import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { findBin, HOST, IS_WIN } from "../platform.js";
import { tr } from "../i18n.js";
import type { Engine, EngineModel } from "../hermes/engines.js";
import { EFFORT_LEVELS, type EffortLevel, type PermissionMode } from "../types.js";

/** §7 decies (v0.17) — Codex CLI (OpenAI), toujours dans un vrai terminal. */

const run = promisify(execFile);

export const CODEX_MODES: PermissionMode[] = ["auto", "acceptEdits", "default"];

export function codexBin(): string | undefined {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const direct = findBin("codex");
  if (direct || !IS_WIN) return direct;
  // Windows, installé par npm : `codex.cmd` ne se lance pas directement, le vrai programme est dans le paquet.
  // Le dossier global de npm varie (nvm, préfixe choisi…) : c'est celui qui contient codex.cmd, donc dans le PATH.
  const dirs = [...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter), path.join(process.env.APPDATA ?? "", "npm")].filter(Boolean);
  const triple = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const native = `codex-win32-${process.arch}`;
  return dirs
    .map((d) => path.join(d, "node_modules", "@openai"))
    .flatMap((d) => [path.join(d, "codex", "node_modules", "@openai", native), path.join(d, native)])
    .map((d) => path.join(d, "vendor", triple, "bin", "codex.exe"))
    .find((p) => fs.existsSync(p));
}

/** auto = relecture automatique des demandes par Codex ; default = lecture seule, le reste se demande. */
export const CODEX_MODE_FLAGS: Partial<Record<PermissionMode, string[]>> = {
  auto: ["--approve-for-me"],
  acceptEdits: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"],
  default: ["--sandbox", "read-only", "--ask-for-approval", "on-request"],
};

type Info = { at: number; version?: string; signedIn: boolean; models?: EngineModel[] };
let info: Info | undefined;
let refreshing = false;

/* eslint-disable @typescript-eslint/no-explicit-any */
function parseModels(json: string | undefined): EngineModel[] | undefined {
  try {
    const list = (JSON.parse(json ?? "").models as any[])
      .filter((m) => m.visibility === "list")
      .map((m) => {
        const efforts = ((m.supported_reasoning_levels ?? []) as any[]).map((x) => x.effort).filter((e): e is EffortLevel => EFFORT_LEVELS.includes(e));
        return {
          id: String(m.slug),
          name: String(m.display_name ?? m.slug),
          loaded: true,
          vision: (m.input_modalities ?? []).includes("image"),
          ...(efforts.length ? { effortLevels: efforts } : {}),
          ...(efforts.includes(m.default_reasoning_level) ? { defaultEffort: m.default_reasoning_level as EffortLevel } : {}),
        };
      });
    return list.length ? list : undefined;
  } catch {
    return undefined;
  }
}

async function refresh(bin: string) {
  if (refreshing) return;
  refreshing = true;
  try {
    const opts = { timeout: 25_000, cwd: os.homedir(), maxBuffer: 16 * 1024 * 1024 };
    const sh = (args: string[]) => run(bin, args, opts).then((r) => r.stdout, () => undefined);
    const login = run(bin, ["login", "status"], opts).then(() => true, (e: { code?: unknown }) => e.code !== 1); // 1 = déconnecté
    const [version, signedIn, models] = await Promise.all([sh(["--version"]), login, sh(["debug", "models"])]);
    info = { at: Date.now(), version: version?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? info?.version, signedIn, models: parseModels(models) ?? info?.models };
  } finally {
    refreshing = false;
  }
}

export function codexEngine(): Engine {
  const bin = codexBin();
  const base: Engine = { id: "codex", name: "Codex · ChatGPT", available: false, runIn: ["terminal"], permissionModes: CODEX_MODES, defaultPermissionMode: "auto" };
  if (!bin) return { ...base, reason: tr`Codex CLI n'est pas installé sur le ${HOST}` };
  if (!info || Date.now() - info.at > (info.signedIn ? 10 : 0.25) * 60_000) void refresh(bin);
  if (!info) return { ...base, reason: tr`Vérification de la connexion…` };
  if (!info.signedIn) return { ...base, version: info.version, reason: tr`Pas connecté : lance « ${"codex login"} » dans un terminal du ${HOST}` };
  return { ...base, available: true, version: info.version, models: info.models };
}
