import { locale, tr } from "./i18n";
export function ago(iso: string, now = Date.now()): string {
  const d = Math.max(0, now - Date.parse(iso)) / 1000;
  if (d < 10) return tr`maintenant`;
  if (d < 60) return `${Math.floor(d)} s`;
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  if (d < 86400) return `${Math.floor(d / 3600)} h`;
  return tr`${Math.floor(d / 86400)} j`;
}

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(s % 60).padStart(2, "0")} s`;
}

export function usd(n: number): string {
  return n.toLocaleString(locale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol" });
}

export function lineCount(s: unknown): number {
  const t = String(s ?? "");
  if (!t) return 0;
  return t.split("\n").length - (t.endsWith("\n") ? 1 : 0);
}

/** « 55 % » en français, « 55% » en anglais. */
export function pct(n: number): string {
  return (n / 100).toLocaleString(locale, { style: "percent", maximumFractionDigits: 0 });
}
