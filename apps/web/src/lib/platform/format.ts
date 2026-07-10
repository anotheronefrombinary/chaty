/**
 * Display formatters for the platform console (pure; no arithmetic on money the
 * server cares about — these are read-only estimates for ops eyes).
 */

/** USD money, e.g. 12.5 → "$12.50". Estimates round to cents. */
export function usd(n: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(Number.isFinite(n) ? n : 0);
}

/** Small USD amounts with more precision, e.g. cost 0.0123 → "$0.0123". */
export function usdPrecise(n: number): string {
  if (!Number.isFinite(n)) return "$0";
  if (n === 0) return "$0";
  const digits = Math.abs(n) < 1 ? 4 : 2;
  return `$${n.toFixed(digits)}`;
}

/** Integer grouping, e.g. 12345 → "12,345". */
export function num(n: number): string {
  return new Intl.NumberFormat("en-US").format(Number.isFinite(n) ? n : 0);
}
