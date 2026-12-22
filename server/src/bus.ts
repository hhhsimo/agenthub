import type { WebSocket } from "ws";
import type { WsEventMap, WsEventType } from "./types.js";

let eventId = 0;
const clients = new Set<WebSocket>();

export function addClient(ws: WebSocket) {
  clients.add(ws);
  ws.on("close", () => clients.delete(ws));
  ws.on("error", () => clients.delete(ws));
}

export function clientCount() {
  return clients.size;
}

export function frame<T extends WsEventType>(type: T, data: WsEventMap[T]): string {
  return JSON.stringify({ type, eventId: ++eventId, ts: new Date().toISOString(), data });
}

type Listener = <T extends WsEventType>(type: T, data: WsEventMap[T]) => void;
const listeners = new Set<Listener>();

/** Écoute interne de tous les événements (notifications push, limites…). */
export function onEvent(fn: Listener) {
  listeners.add(fn);
}

/** Diffuse un événement à tous les clients WS connectés. */
export function emit<T extends WsEventType>(type: T, data: WsEventMap[T]) {
  for (const fn of listeners) {
    try {
      fn(type, data);
    } catch (e) {
      console.error(`[bus] écouteur ${type} : ${(e as Error).message}`);
    }
  }
  const payload = frame(type, data);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(payload);
  }
}

export function sendTo<T extends WsEventType>(ws: WebSocket, type: T, data: WsEventMap[T]) {
  if (ws.readyState === ws.OPEN) ws.send(frame(type, data));
}
