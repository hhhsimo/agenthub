import type { WsEvent } from "./types";

export type SocketState = "connecting" | "connected" | "disconnected";

type Handlers = {
  onEvent: (ev: WsEvent) => void;
  onState: (s: SocketState, detail?: string) => void;
  onVisibility?: () => void;
};

/** WebSocket avec reconnexion (backoff 1 s → 30 s) et ping toutes les 25 s (CONTRACT §5.3–5.4). */
export class HubSocket {
  private ws: WebSocket | null = null;
  private retry = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private pongTimer: number | undefined;
  private stopped = false;

  constructor(
    private url: string,
    private h: Handlers,
  ) {}

  /** v0.8 : dire au Mac si l'app est au premier plan (pas de push en double). Ignoré par les serveurs plus anciens. */
  sendPresence(p: { deviceId: string; visible: boolean; sessionId?: string }): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "presence", ...p }));
  }

  start(): void {
    this.stopped = false;
    this.open();
    window.addEventListener("online", this.reconnectNow);
    document.addEventListener("visibilitychange", this.onVisible);
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener("online", this.reconnectNow);
    document.removeEventListener("visibilitychange", this.onVisible);
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  /** Après une mise en veille de la tablette : vérifier tout de suite la connexion. */
  private onVisible = () => {
    this.h.onVisibility?.();
    if (document.visibilityState !== "visible" || this.stopped) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) this.reconnectNow();
    else this.ping();
  };

  private reconnectNow = () => {
    if (this.stopped) return;
    this.retry = 0;
    window.clearTimeout(this.retryTimer);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    this.open();
  };

  private open(): void {
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
    }
    this.h.onState("connecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.h.onState("connected");
      this.pingTimer = window.setInterval(() => this.ping(), 25000);
    };
    ws.onmessage = (e) => {
      window.clearTimeout(this.pongTimer);
      let ev: WsEvent;
      try {
        ev = JSON.parse(String(e.data)) as WsEvent;
      } catch {
        return;
      }
      if (ev && typeof ev.type === "string") this.h.onEvent(ev);
    };
    ws.onclose = () => {
      this.ws = null;
      this.clearTimers();
      this.h.onState("disconnected");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose suit toujours
    };
  }

  private ping(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ type: "ping" }));
    window.clearTimeout(this.pongTimer);
    // Pas de réponse en 10 s : la connexion est morte (Wi-Fi coupé, veille…)
    this.pongTimer = window.setTimeout(() => this.ws?.close(), 10000);
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(30000, 1000 * 2 ** this.retry);
    this.retry += 1;
    this.retryTimer = window.setTimeout(() => this.open(), delay);
  }

  private clearTimers(): void {
    window.clearInterval(this.pingTimer);
    window.clearTimeout(this.pongTimer);
    window.clearTimeout(this.retryTimer);
  }
}
