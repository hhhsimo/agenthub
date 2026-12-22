import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { SERVER_ROOT } from "../config.js";
import { tr } from "../i18n.js";

/**
 * Accès à Windows (écrans, fenêtres, captures, applis, GPU…) par un PowerShell gardé ouvert
 * (scripts/win-helper.ps1) : en relancer un à chaque demande coûterait 0,5 à 1 s.
 * Deux exemplaires : `screen` (rapide) et `metrics` (compteurs lents), pour qu'une mesure ne retarde pas une capture.
 */

const SCRIPT = path.join(SERVER_ROOT, "scripts", "win-helper.ps1");
const POWERSHELL = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

type Waiting = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

class Helper {
  private proc?: ChildProcess;
  private waiting = new Map<number, Waiting>();
  private nextId = 1;
  private onStart: { cmd: string; params: object }[] = [];

  private start(): ChildProcess {
    if (this.proc) return this.proc;
    const p = spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = p;
    let tail = "";
    p.stderr!.on("data", (d) => (tail = (tail + d.toString()).slice(-800)));
    p.stdin!.on("error", () => {}); // process terminé pendant l'écriture : "exit" rejette les demandes
    readline.createInterface({ input: p.stdout! }).on("line", (line) => {
      let r: { id: number; ok: boolean; data?: unknown; error?: string };
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      const w = this.waiting.get(r.id);
      if (!w) return;
      this.waiting.delete(r.id);
      clearTimeout(w.timer);
      if (r.ok) w.resolve(r.data);
      else w.reject(new Error(r.error || tr`erreur inconnue`));
    });
    const end = (why: string) => {
      if (this.proc !== p) return;
      this.proc = undefined;
      for (const w of this.waiting.values()) {
        clearTimeout(w.timer);
        w.reject(new Error(why));
      }
      this.waiting.clear();
    };
    p.on("error", (e) => end(e.message));
    p.on("exit", (code) => end(tr`assistant Windows arrêté (code ${code}) ${tail.trim()}`));
    for (const c of this.onStart) this.write(p, 0, c.cmd, c.params);
    return p;
  }

  private write(p: ChildProcess, id: number, cmd: string, params: object) {
    // \u… pour tout ce qui n'est pas ASCII : aucun souci d'encodage de console
    const json = JSON.stringify({ id, cmd, ...params }).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
    p.stdin!.write(json + "\n");
  }

  call<T>(cmd: string, params: object = {}, timeoutMs = 20_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const p = this.start();
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(tr`${cmd} : délai dépassé`));
        p.kill(); // bloqué : un nouveau démarrera à la prochaine demande
      }, timeoutMs);
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write(p, id, cmd, params);
    });
  }

  /** Commande à refaire à chaque (re)démarrage de l'assistant (ex. empêcher la veille). */
  keep(cmd: string, params: object = {}) {
    this.onStart.push({ cmd, params });
    if (this.proc) this.write(this.proc, 0, cmd, params);
    else this.start();
  }

  stop() {
    this.proc?.kill();
  }
}

export const screenHelper = new Helper();
export const metricsHelper = new Helper();

process.on("exit", () => {
  screenHelper.stop();
  metricsHelper.stop();
});

/**
 * ConvertTo-Json (PowerShell 5.1) peut aplatir une liste d'un seul élément, ou l'emballer en { value, Count } :
 * toujours rendre un tableau.
 */
export function asList<T>(v: T[] | null | undefined): T[] {
  const x = v as unknown;
  if (x === null || x === undefined) return [];
  if (Array.isArray(x)) return x as T[];
  if (typeof x === "object" && "value" in x && "Count" in x && Array.isArray((x as { value: unknown }).value)) return (x as { value: T[] }).value;
  return [x as T];
}
