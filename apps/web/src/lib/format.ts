/**
 * Display helpers. Money stays a numeric(12,2) string end-to-end — these
 * format for display only and never do arithmetic on prices.
 */

/** "49.90" → "49.90 GEL"; a range renders "12.00–19.99 GEL". */
export function formatPriceRange(
  min: string | null,
  max: string | null,
  currency: string,
): string {
  if (min == null && max == null) return "—";
  if (min != null && max != null && min !== max) {
    return `${min}–${max} ${currency}`;
  }
  return `${min ?? max} ${currency}`;
}

export function formatPrice(price: string, currency: string): string {
  return `${price} ${currency}`;
}

/** Compact relative timestamp for table cells; falls back to a date. */
export function formatRelativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** ISO 4217 codes offered in currency selects (default first — SPEC: no silent USD). */
export const CURRENCIES = [
  "GEL",
  "USD",
  "EUR",
  "GBP",
  "TRY",
  "UAH",
  "AMD",
  "AZN",
  "PLN",
  "RON",
] as const;
export type Currency = (typeof CURRENCIES)[number];

/**
 * <input type="datetime-local"> ⇄ ISO-8601 UTC. The input speaks local
 * wall-clock ("2026-07-20T14:30"); the API speaks UTC ISO. Conversion is
 * timezone-correct via Date (times only — money never passes through here).
 */
export function localInputFromIso(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function isoFromLocalInput(local: string): string | null {
  if (local.trim() === "") return null;
  const date = new Date(local);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}
