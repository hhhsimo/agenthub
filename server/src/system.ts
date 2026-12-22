import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { loadConfig } from "./config.js";
import { preferredAddress } from "./net.js";
import { IS_MAC, IS_WIN, isInside } from "./platform.js";
import { findProjectFor, listProjectBases } from "./projects.js";
import { asList, metricsHelper } from "./win32/helper.js";
import { tr } from "./i18n.js";

const run = promisify(execFile);

export type DevPort = {
  port: number;
  address: string;
  pid: number;
  process: string;
  command?: string;
  cwd?: string;
  projectId?: string;
  url?: string;
};

export type SystemInfo = {
  hostname: string;
  uptimeSec: number;
  ts: string;
  cpu: { model: string; cores: number; usagePercent: number; loadAvg: [number, number, number] };
  memory: { totalBytes: number; usedBytes: number; usagePercent: number };
  gpu: { name: string; usagePercent: number | null };
  ports: DevPort[];
};

/* ---------- CPU : échantillonnage en tâche de fond ---------- */

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  return { idle, total };
}

let lastTimes = cpuTimes();
let cpuUsage = 0;
setInterval(() => {
  const now = cpuTimes();
  const dt = now.total - lastTimes.total;
  if (dt > 0) cpuUsage = Math.round((1 - (now.idle - lastTimes.idle) / dt) * 1000) / 10;
  lastTimes = now;
}, 1000).unref();

/* ---------- mémoire (équivalent "Mémoire utilisée" du Moniteur d'activité) ---------- */

export async function memory() {
  const total = os.totalmem();
  try {
    if (!IS_MAC) throw new Error("vm_stat : macOS seulement");
    const { stdout } = await run("vm_stat");
    const page = Number(stdout.match(/page size of (\d+) bytes/)?.[1] ?? 16384);
    const get = (label: string) => Number(stdout.match(new RegExp(`${label}:\\s+(\\d+)`))?.[1] ?? 0);
    const used = (get("Anonymous pages") - get("Pages purgeable") + get("Pages wired down") + get("Pages occupied by compressor")) * page;
    return { totalBytes: total, usedBytes: used, usagePercent: Math.round((used / total) * 1000) / 10 };
  } catch {
    const used = total - os.freemem();
    return { totalBytes: total, usedBytes: used, usagePercent: Math.round((used / total) * 1000) / 10 };
  }
}

/* ---------- GPU (macOS : ioreg, sans sudo ; Windows : compteurs de performance) ---------- */

let gpuName: string | undefined;

/** Windows : la lecture des compteurs prend ~1 s → on rend la dernière mesure et on relance en arrière-plan. */
let winGpu: SystemInfo["gpu"] = { name: "GPU", usagePercent: null };
let winGpuBusy = false;
function gpuWindows() {
  if (!winGpuBusy) {
    winGpuBusy = true;
    metricsHelper
      .call<SystemInfo["gpu"]>("gpu", {}, 30_000)
      .then((g) => (winGpu = { name: g.name, usagePercent: typeof g.usagePercent === "number" ? Math.round(g.usagePercent) : null }))
      .catch(() => {})
      .finally(() => (winGpuBusy = false));
  }
  return winGpu;
}

async function gpu() {
  if (IS_WIN) return gpuWindows();
  try {
    const { stdout } = await run("ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]);
    if (!gpuName) {
      const model = stdout.match(/"model" = "([^"]+)"/)?.[1] ?? os.cpus()[0]?.model ?? "GPU";
      const cores = stdout.match(/"gpu-core-count" = (\d+)/)?.[1];
      gpuName = cores ? tr`${model} (${cores} cœurs GPU)` : model;
    }
    const u = stdout.match(/"Device Utilization %"=(\d+)/)?.[1];
    return { name: gpuName, usagePercent: u !== undefined ? Number(u) : null };
  } catch {
    return { name: gpuName ?? tr`inconnu`, usagePercent: null };
  }
}

/* ---------- ports TCP en écoute ---------- */

/** Processus (préfixe du nom lsof) ignorés par défaut : services système / applis non-dev. */
const DEFAULT_IGNORED = IS_WIN
  ? ["svchost", "lsass", "wininit", "services", "spoolsv", "System", "Spotify", "Discord", "steam", "OneDrive", "Dropbox", "figma_agent", "Adobe", "Creative Cloud", "NVIDIA", "nvcontainer", "tailscaled"]
  : ["ControlCe", "rapportd", "sharingd", "identitys", "logioptio", "LogiPlugi", "Spotify", "Dropbox", "figma_age", "Adobe", "Creative", "remoted", "Discord"];

/** Windows : netstat (rapide) + nom et commande des process ; le dossier de travail n'est pas lisible → déduit de la commande. */
async function portsWindows(): Promise<DevPort[]> {
  const { stdout } = await run("netstat", ["-ano", "-p", "TCP"], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  const v6 = await run("netstat", ["-ano", "-p", "TCPv6"], { maxBuffer: 8 * 1024 * 1024, windowsHide: true }).catch(() => ({ stdout: "" }));
  const byKey = new Map<string, DevPort>();
  for (const line of `${stdout}\n${v6.stdout}`.split(/\r?\n/)) {
    // en écoute = adresse distante à zéro (le mot LISTENING, lui, dépend de la langue de Windows)
    const m = line.trim().match(/^TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)$/i);
    if (!m) continue;
    const address = m[1].replace(/^\[|\]$/g, "");
    const port = Number(m[2]);
    const pid = Number(m[3]);
    if (port < 1024 || port >= 49152 || pid === process.pid || pid <= 4) continue;
    const key = `${pid}:${port}`;
    const prev = byKey.get(key);
    if (!prev || address === "0.0.0.0" || (address === "::" && prev.address !== "0.0.0.0")) byKey.set(key, { port, address, pid, process: "" });
  }
  const list = [...byKey.values()];
  if (!list.length) return [];
  const infos = await procInfo([...new Set(list.map((p) => p.pid))]);
  const ignored = [...DEFAULT_IGNORED, ...loadConfig().ignoreProcesses].map((s) => s.toLowerCase());
  const projects = listProjectBases();
  const out: DevPort[] = [];
  for (const p of list) {
    const info = infos.get(p.pid);
    p.process = (info?.name ?? "").replace(/\.exe$/i, "");
    if (!p.process || ignored.some((i) => p.process.toLowerCase().startsWith(i))) continue;
    // services de Windows : hors des dossiers de l'utilisateur et sans intérêt ici
    if (info?.command && /^"?C:\\Windows\\/i.test(info.command)) continue;
    if (info?.command) {
      p.command = info.command.slice(0, 200);
      const paths = info.command.match(/[A-Za-z]:\\[^"*?<>|]+/g) ?? [];
      const proj = projects.filter((x) => paths.some((c) => isInside(x.path, c.trim()))).sort((a, b) => b.path.length - a.path.length)[0];
      if (proj) {
        p.cwd = proj.path;
        p.projectId = proj.id;
      }
    }
    out.push(withUrl(p));
  }
  return out.sort((a, b) => a.port - b.port);
}

type ProcRow = { pid: number; name: string; command: string };
const procCache = new Map<number, { name: string; command: string; at: number }>();
async function procInfo(pids: number[]): Promise<Map<number, { name: string; command: string }>> {
  const missing = pids.filter((p) => Date.now() - (procCache.get(p)?.at ?? 0) > 60_000);
  if (missing.length) {
    const rows = asList(await metricsHelper.call<ProcRow[]>("procs", { pids: missing }, 30_000).catch((): ProcRow[] => []));
    for (const r of rows) procCache.set(r.pid, { name: r.name, command: r.command, at: Date.now() });
  }
  for (const k of procCache.keys()) if (!pids.includes(k)) procCache.delete(k);
  return procCache;
}

function withUrl(p: DevPort): DevPort {
  const any = p.address === "0.0.0.0" || p.address === "::";
  if (any || !/^(127\.|::1$)/.test(p.address)) p.url = `http://${any ? preferredAddress() : p.address.includes(":") ? `[${p.address}]` : p.address}:${p.port}`;
  return p;
}

async function ports(): Promise<DevPort[]> {
  if (IS_WIN) return portsWindows().catch(() => []);
  let out = "";
  try {
    ({ stdout: out } = await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { maxBuffer: 8 * 1024 * 1024 }));
  } catch (e) {
    out = (e as { stdout?: string }).stdout ?? ""; // lsof sort en 1 si certains fichiers sont inaccessibles
  }
  const ignored = [...DEFAULT_IGNORED, ...loadConfig().ignoreProcesses].map((s) => s.toLowerCase());
  const byKey = new Map<string, DevPort>();
  let pid = 0;
  let proc = "";
  for (const line of out.split("\n")) {
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") pid = Number(val);
    else if (tag === "c") proc = val;
    else if (tag === "n") {
      const m = val.match(/^(.*):(\d+)$/);
      if (!m) continue;
      const address = m[1].replace(/^\[|\]$/g, "").replace(/^\*$/, "0.0.0.0");
      const port = Number(m[2]);
      if (port < 1024 || port >= 49152 || pid === process.pid) continue;
      if (ignored.some((i) => proc.toLowerCase().startsWith(i))) continue;
      const key = `${pid}:${port}`;
      const prev = byKey.get(key);
      const isOpen = address === "0.0.0.0" || address === "::";
      if (!prev || (isOpen && prev.address !== "0.0.0.0")) {
        byKey.set(key, { port, address: address === "::" ? "::" : address, pid, process: proc });
      }
    }
  }
  const list = [...byKey.values()];
  const pids = [...new Set(list.map((p) => p.pid))];
  const [commands, cwds] = await Promise.all([commandLines(pids), workingDirs(pids)]);
  for (const p of list) {
    const cmd = commands.get(p.pid);
    if (cmd) p.command = cmd.slice(0, 200);
    const cwd = cwds.get(p.pid);
    if (cwd && cwd !== "/") {
      p.cwd = cwd;
      p.projectId = findProjectFor(cwd)?.id;
    }
    withUrl(p);
  }
  return list.sort((a, b) => a.port - b.port);
}

async function commandLines(pids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (!pids.length) return map;
  try {
    const { stdout } = await run("ps", ["-o", "pid=,command=", "-p", pids.join(",")]);
    for (const line of stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (m) map.set(Number(m[1]), m[2]);
    }
  } catch {
    /* ignoré */
  }
  return map;
}

async function workingDirs(pids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (!pids.length) return map;
  let out = "";
  try {
    ({ stdout: out } = await run("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"]));
  } catch (e) {
    out = (e as { stdout?: string }).stdout ?? "";
  }
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n") map.set(pid, line.slice(1));
  }
  return map;
}

/* ---------- agrégat (cache 2 s) ---------- */

let cache: { at: number; value: Promise<SystemInfo> } | undefined;

export function systemInfo(): Promise<SystemInfo> {
  if (cache && Date.now() - cache.at < 2000) return cache.value;
  const value = (async (): Promise<SystemInfo> => {
    const [mem, g, p] = await Promise.all([memory(), gpu(), ports()]);
    const la = os.loadavg();
    return {
      hostname: os.hostname(),
      uptimeSec: Math.round(os.uptime()),
      ts: new Date().toISOString(),
      cpu: { model: os.cpus()[0]?.model ?? tr`inconnu`, cores: os.cpus().length, usagePercent: cpuUsage, loadAvg: [la[0], la[1], la[2]] },
      memory: mem,
      gpu: g,
      ports: p,
    };
  })();
  cache = { at: Date.now(), value };
  value.catch(() => (cache = undefined));
  return value;
}
