/**
 * Integer-cents money math for the orders module (SPEC §3 iron rule 5 / §11.3).
 *
 * Prices are numeric(12,2) strings end-to-end — NEVER floats. Every order line
 * total and the grand total is recomputed here from the resolved
 * product_variants price; the model's arithmetic is never trusted. All math is
 * done in integer cents so `0.1 + 0.2` float drift can never mint a wrong total.
 */

/** Max cents we will handle (fits numeric(12,2): 10 int digits + 2 frac). */
const MAX_CENTS = 9_999_999_999_99; // 12 digits total

/** Money string the DB round-trips: optional sign never expected here (prices ≥ 0). */
const MONEY_RE = /^\d{1,10}(\.\d{1,2})?$/;

/**
 * Parse a numeric(12,2) money string ("12.00", "12", "12.5") to integer cents.
 * Returns null for anything that is not a clean non-negative 2-dp amount — the
 * caller treats null as a data error and fails closed (never inserts an order).
 */
export function moneyToCents(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!MONEY_RE.test(t)) return null;
  const [intPart, fracPartRaw = ""] = t.split(".");
  const frac = (fracPartRaw + "00").slice(0, 2);
  const cents = Number(intPart) * 100 + Number(frac);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_CENTS) return null;
  return cents;
}

/** Format integer cents back to the canonical numeric(12,2) string ("1200" → "12.00"). */
export function centsToMoney(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new RangeError(`centsToMoney: invalid cents ${cents}`);
  }
  const int = Math.floor(cents / 100);
  const frac = cents % 100;
  return `${int}.${frac.toString().padStart(2, "0")}`;
}

/**
 * Recompute one line total: unit price (money string) × quantity (positive int).
 * Returns null on any parse/overflow problem so the caller fails closed.
 */
export function lineTotalCents(unitPrice: string, qty: number): number | null {
  if (!Number.isInteger(qty) || qty <= 0) return null;
  const unit = moneyToCents(unitPrice);
  if (unit === null) return null;
  const total = unit * qty;
  if (!Number.isSafeInteger(total) || total > MAX_CENTS) return null;
  return total;
}

/** Sum integer-cent amounts, guarding overflow. */
export function sumCents(parts: readonly number[]): number | null {
  let acc = 0;
  for (const p of parts) {
    if (!Number.isSafeInteger(p) || p < 0) return null;
    acc += p;
    if (!Number.isSafeInteger(acc) || acc > MAX_CENTS) return null;
  }
  return acc;
}
