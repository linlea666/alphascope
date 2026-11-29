/** Times are stored in UTC; zh pages show Beijing time and en pages show UTC, always labelled. */
export function zoneFor(locale: string, tz?: string | null): string {
  return tz ?? (locale === "zh" ? "Asia/Shanghai" : "UTC");
}

export function fmtTime(iso: string | null | undefined, locale: string, tz?: string | null): string {
  if (!iso) return "—";
  const zone = zoneFor(locale, tz);
  const s = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-GB", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date(iso));
  const label = zone === "UTC" ? "UTC" : zone === "Asia/Shanghai" ? (locale === "zh" ? "北京" : "UTC+8") : zone;
  return `${s} ${label}`;
}

export function fmtUsd(v: number | string | null | undefined): string {
  if (v === null || v === undefined) return "—";
  const n = Number(v);
  const a = Math.abs(n);
  const s = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}K` : a.toFixed(2);
  return `${n < 0 ? "-" : ""}$${s}`;
}

export function shortKey(key: string | null | undefined): string {
  if (!key) return "—";
  if (key.startsWith("okx:")) return `OKX·${key.slice(-6)}`;
  if (key.startsWith("binance:")) return `币安·${key.slice(8)}`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/** The reviewer's seven 1-5 scores as one 0-100 number (mean x 20), as the backend's review.total_score. */
export function reviewTotal(scores: Record<string, number> | null | undefined): number | null {
  const vals = Object.values(scores ?? {}).filter((v) => typeof v === "number");
  return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 20) : null;
}

/** "2h 5m" / "40m" since an instant. */
export function ago(iso: string | null | undefined, now: number): { text: string; hours: number } | null {
  if (!iso) return null;
  const min = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  return { text: min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ""}` : `${min}m`, hours: min / 60 };
}
