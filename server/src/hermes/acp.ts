import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { tr } from "../i18n.js";

/** Client JSON-RPC minimal pour l'Agent Client Protocol (une ligne JSON par message, sur stdio). */

/* eslint-disable @typescript-eslint/no-explicit-any */
export type AcpHandlers = {
  onNotification: (method: string, params: any) => void;
  onRequest: (method: string, params: any) => Promise<any>;
  onExit: (code: number | null, stderrTail: string) => void;
};

export class AcpConnection {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private stderrTail = "";
  exited = false;

  constructor(bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }, private h: AcpHandlers) {
    this.proc = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => this.onLine(line));
    this.proc.stderr.on("data", (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000);
      if (process.env.DEBUG_HERMES) process.stderr.write(`[hermes] ${d}`);
    });
    this.proc.on("error", (e) => this.finish(null, e.message));
    this.proc.on("exit", (code) => this.finish(code));
    this.proc.stdin.on("error", () => {});
  }

  private finish(code: number | null, extra?: string) {
    if (this.exited) return;
    this.exited = true;
    const tail = extra ? `${this.stderrTail}\n${extra}` : this.stderrTail;
    for (const p of this.pending.values()) p.reject(new Error(lastErrorLine(tail) || tr`Hermes s'est arrêté`));
    this.pending.clear();
    this.h.onExit(code, tail);
  }

  private write(m: unknown) {
    if (this.exited) return;
    this.proc.stdin.write(JSON.stringify(m) + "\n");
  }

  private onLine(line: string) {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return; // ligne non JSON (ne devrait pas arriver sur stdout)
    }
    if (m.method && m.id !== undefined) {
      this.h
        .onRequest(m.method, m.params)
        .then((result) => this.write({ jsonrpc: "2.0", id: m.id, result }))
        .catch((e: Error) => this.write({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: e.message } }));
    } else if (m.method) {
      this.h.onNotification(m.method, m.params);
    } else if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message ?? JSON.stringify(m.error)));
      else p.resolve(m.result);
    }
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    if (this.exited) return Promise.reject(new Error(tr`Hermes n'est plus lancé`));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  kill() {
    if (this.exited) return;
    this.proc.kill("SIGTERM");
    setTimeout(() => {
      if (!this.exited) this.proc.kill("SIGKILL");
    }, 3000).unref();
  }
}

export function lastErrorLine(tail: string): string {
  const lines = tail.split("\n").map((l) => l.trim()).filter(Boolean);
  const err = [...lines].reverse().find((l) => /error|exception|traceback|refused|failed/i.test(l));
  return (err ?? lines.at(-1) ?? "").slice(0, 300);
}
