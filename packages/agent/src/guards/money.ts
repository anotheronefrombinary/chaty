/**
 * Money extraction + canonicalization for the §16.4 price-integrity guard.
 *
 * These are pure string/number helpers (~microseconds) — they cannot
 * hallucinate. They deliberately over-detect (fail-closed): a draft number that
 * is money-shaped or currency-adjacent is treated as a price that MUST trace to
 * a tool result. Spelled-out numerals are a crude digits-only backstop until the
 * §16.5 verifier ships (a draft pairing number-words with currency terms is a
 * violation).
 *
 * Target locales (SPEC §16.4): USD/EUR/GBP and Georgian ₾/GEL. Digit-formatted
 * amounts across those locales — currency symbols and thousands separators — are
 * canonicalized to a comparable numeric string (no float arithmetic).
 */

/** Currency symbols in scope (SPEC §16.4: incl. ₾). */
export const CURRENCY_SYMBOLS = "$€£₾";

/** Currency words in scope, matched case-insensitively at a word boundary. */
export const CURRENCY_WORD_SOURCE =
  "usd|eur|gbp|gel|lari|tetri|dollars?|euros?|pounds?|cents?";

const CURRENCY_WORD_AT_START = new RegExp(`^(?:${CURRENCY_WORD_SOURCE})\\b`, "i");
/** A currency word sitting immediately BEFORE a number ("GEL 199", "USD 50"). */
const CURRENCY_WORD_AT_END = new RegExp(`\\b(?:${CURRENCY_WORD_SOURCE})\\s?$`, "i");

/** Number-words that, paired with a currency term, are a spelled-out price. */
const NUMBER_WORD_SOURCE =
  "zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|" +
  "thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|" +
  "thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion";

const NUMBER_WORD_RE = new RegExp(`\\b(?:${NUMBER_WORD_SOURCE})\\b`, "gi");
const CURRENCY_TERM_RE = new RegExp(
  `[${CURRENCY_SYMBOLS}]|\\b(?:${CURRENCY_WORD_SOURCE})\\b`,
  "i",
);

/**
 * Canonicalize a numeric token (possibly with locale separators) to a stable
 * comparison string, or null if it is not a parseable number. No float math —
 * pure string manipulation.
 *
 *   "49.99"     → "49.99"      "1,299.00" → "1299"     "5.00" → "5"
 *   "1.299,00"  → "1299"       "1,299"    → "1299"     "49,99" → "49.99"
 *
 * Rules for the ambiguous single-separator cases:
 *  - both "," and "." present → the LAST one is the decimal separator.
 *  - only "," → 3 trailing digits = thousands ("1,299"→1299); else decimal.
 *  - only "." → single dot is decimal (the DB stores dot-decimal); multiple
 *    dots are treated as thousands ("1.299.000"→1299000).
 */
export function canonicalMoney(raw: string): string | null {
  let t = raw.trim();
  // strip surrounding currency symbols / spaces the caller may have kept
  t = t.replace(new RegExp(`[${CURRENCY_SYMBOLS}\\s]`, "g"), "");
  if (t === "" || !/[0-9]/.test(t)) return null;
  if (!/^[0-9.,]+$/.test(t)) return null;

  const hasComma = t.includes(",");
  const hasDot = t.includes(".");
  let intPart: string;
  let fracPart: string;

  if (hasComma && hasDot) {
    const decSep = t.lastIndexOf(",") > t.lastIndexOf(".") ? "," : ".";
    const thouSep = decSep === "," ? "." : ",";
    const cleaned = t.split(thouSep).join("");
    const parts = cleaned.split(decSep);
    if (parts.length !== 2) return null;
    intPart = parts[0] ?? "";
    fracPart = parts[1] ?? "";
  } else if (hasComma) {
    const parts = t.split(",");
    if (parts.length === 2 && (parts[1]?.length ?? 0) !== 3) {
      intPart = parts[0] ?? "";
      fracPart = parts[1] ?? "";
    } else {
      intPart = parts.join("");
      fracPart = "";
    }
  } else if (hasDot) {
    const parts = t.split(".");
    if (parts.length === 2) {
      intPart = parts[0] ?? "";
      fracPart = parts[1] ?? "";
    } else {
      intPart = parts.join("");
      fracPart = "";
    }
  } else {
    intPart = t;
    fracPart = "";
  }

  if (!/^[0-9]+$/.test(intPart)) return null;
  if (fracPart !== "" && !/^[0-9]+$/.test(fracPart)) return null;

  intPart = intPart.replace(/^0+(?=[0-9])/, "");
  fracPart = fracPart.replace(/0+$/, "");
  return fracPart === "" ? intPart : `${intPart}.${fracPart}`;
}

/** A money amount found in text, with its start index (for §16.4 attribution). */
export interface MoneyHit {
  /** Canonical comparison string (see canonicalMoney). */
  amount: string;
  /** Index of the numeric token's first character in the source text. */
  index: number;
}

const NUMBER_TOKEN_RE = /\d[\d.,]*\d|\d/g;

function currencyBefore(text: string, i: number): boolean {
  let k = i - 1;
  if (k >= 0 && text[k] === " ") k--;
  return k >= 0 && CURRENCY_SYMBOLS.includes(text[k] as string);
}

/** A currency WORD (not symbol) immediately before the number: "GEL 199", "USD 50". */
function currencyWordBefore(text: string, i: number): boolean {
  return CURRENCY_WORD_AT_END.test(text.slice(Math.max(0, i - 14), i));
}

function currencyAfter(text: string, j: number): boolean {
  let k = j;
  if (k < text.length && text[k] === " ") k++;
  if (k < text.length && CURRENCY_SYMBOLS.includes(text[k] as string)) return true;
  return CURRENCY_WORD_AT_START.test(text.slice(k, k + 12));
}

/** Does the token end with a 2-digit fractional group (money-shaped)? */
function isMoneyShaped(token: string): boolean {
  return /[.,]\d{2}$/.test(token);
}

/** Options for extractMoneyAmounts. */
export interface ExtractMoneyOptions {
  /**
   * Product/zone labels from the current turn's tool results (lowercased). When
   * provided, a BARE product-magnitude integer that sits in a price-cue position
   * next to one of these names ALSO counts as money — catching "the Aurora lamp
   * is 199" (no currency symbol, no cents). Off by default so union-harvesting in
   * results.ts is unaffected; only the price guard passes labels.
   */
  labels?: readonly string[];
}

/**
 * A price cue immediately before a bare integer: "is/are/costs/priced/for/at/…".
 * This, plus product-name adjacency, is what separates a bare price ("the lamp
 * is 199") from a bare quantity ("has 12 modes", "size 42").
 */
const PRICE_CUE_BEFORE =
  /(?:\b(?:is|are|was|were|costs?|priced?|price|sells?|selling|from|for|at|only|just|about|around|approximately)\b|['’]s|[:=])\s*$/i;
/** A price cue immediately after a bare integer: "199 for", "199 each". */
const PRICE_CUE_AFTER = /^\s*(?:for|per|each|apiece)\b/i;
/** How close (chars) a product/zone name must sit for a bare integer to read as its price. */
const LABEL_WINDOW = 40;

/**
 * A bare, separator-free integer of product-price magnitude (2–6 digits) that
 * sits in a price-cue position AND within LABEL_WINDOW chars of a product/zone
 * name from the tool results. Fail-closed by design: a real price here traces to
 * the union and passes; a fabricated one ("Aurora lamp is 199" when it is 249)
 * does not. The two gates (price cue + name adjacency) keep quantities, sizes,
 * counts, and years from being mistaken for prices.
 */
function bareIntegerPriceNearLabel(
  text: string,
  lower: string,
  labels: readonly string[],
  token: string,
  index: number,
  end: number,
): boolean {
  if (!/^\d{2,6}$/.test(token)) return false;
  const before = text.slice(Math.max(0, index - 24), index);
  const after = text.slice(end, end + 10);
  if (!PRICE_CUE_BEFORE.test(before) && !PRICE_CUE_AFTER.test(after)) return false;
  for (const label of labels) {
    if (label.length < 3) continue;
    let from = 0;
    for (;;) {
      const pos = lower.indexOf(label, from);
      if (pos === -1) break;
      const lend = pos + label.length;
      const dist = lend <= index ? index - lend : pos >= end ? pos - end : 0;
      if (dist <= LABEL_WINDOW) return true;
      from = lend;
    }
  }
  return false;
}

/**
 * Extract every money amount from arbitrary text. A numeric token counts as
 * money when it is currency-adjacent (symbol OR word, either side), money-shaped
 * (a trailing 2-decimal group), or — when tool-result `labels` are supplied — a
 * bare product-magnitude integer in a price-cue position next to one of those
 * names. Bare integers with none of those signals ("size 42", "2 days") are
 * ignored. Each hit carries the canonical amount and its position.
 */
export function extractMoneyAmounts(text: string, opts?: ExtractMoneyOptions): MoneyHit[] {
  const hits: MoneyHit[] = [];
  const labels = opts?.labels ?? [];
  const lower = labels.length > 0 ? text.toLowerCase() : "";
  for (const match of text.matchAll(NUMBER_TOKEN_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    const end = index + token.length;
    const isMoney =
      currencyBefore(text, index) ||
      currencyWordBefore(text, index) ||
      currencyAfter(text, end) ||
      isMoneyShaped(token) ||
      (labels.length > 0 &&
        bareIntegerPriceNearLabel(text, lower, labels, token, index, end));
    if (!isMoney) continue;
    const canonical = canonicalMoney(token);
    if (canonical !== null) hits.push({ amount: canonical, index });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// v1.3 §4/§16.4 — discount-percent + coupon-code extraction
// ---------------------------------------------------------------------------

/**
 * A percent token: "10%", "12.5%", "10 percent". `percent\b` (not `%\b`) so the
 * word form excludes "percentage" while the `%` symbol form — which is followed
 * by a non-word char — still matches (a `\b` after `%` never fires).
 */
const PERCENT_TOKEN_RE = /(\d+(?:\.\d+)?)\s?(?:%|percent\b)/gi;
/** A discount cue word — a percent only counts as a discount RATE near one of these. */
const DISCOUNT_CUE_RE =
  /\b(?:off|discount(?:s|ed)?|save|savings|sale|promo(?:tion)?s?)\b/i;
/** How far (chars) either side of a percent token a discount cue is read as its context. */
const DISCOUNT_CUE_WINDOW = 24;

/** A percent found in DISCOUNT context, with its canonical value and start index. */
export interface DiscountPercentHit {
  /** Canonical percent string ("10", "12.5" — trailing zeros stripped). */
  value: string;
  /** Index of the numeric token's first character in the source text. */
  index: number;
}

/**
 * Extract every percent uttered in a DISCOUNT context ("10% off", "save 20%",
 * "12.5 percent discount"). A percent only counts when a discount cue word
 * (`off|discount|save|sale|promo|…`) sits within DISCOUNT_CUE_WINDOW chars either
 * side — so "battery lasts 80% longer" is ignored. `value` is canonicalized via
 * canonicalMoney so "10.0%" and "10%" compare equal to a stored "10".
 */
export function extractDiscountPercents(text: string): DiscountPercentHit[] {
  const hits: DiscountPercentHit[] = [];
  for (const match of text.matchAll(PERCENT_TOKEN_RE)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const index = match.index ?? 0;
    const end = index + match[0].length;
    const window = text.slice(
      Math.max(0, index - DISCOUNT_CUE_WINDOW),
      end + DISCOUNT_CUE_WINDOW,
    );
    if (!DISCOUNT_CUE_RE.test(window)) continue;
    const value = canonicalMoney(raw);
    if (value !== null) hits.push({ value, index });
  }
  return hits;
}

/**
 * Coupon CODE candidates uttered in the draft (SPEC §4): an uppercased token that
 * follows a code cue word (`code|coupon|promo code|voucher`) with ≤3 separators
 * between. Pure-numeric captures are EXCLUDED (those are quantities/prices covered
 * by the price guards). Code VALUES are never in tool results, so any candidate
 * can only be legitimate if it ECHOES a customer message (see couponCodeIntegrity).
 */
const COUPON_CODE_RE =
  /\b(?:code|coupon|promo\s?code|voucher)\b[\s:"'“”`]{0,3}([A-Za-z0-9][A-Za-z0-9_-]{2,31})/gi;

export function extractCouponCodeCandidates(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(COUPON_CODE_RE)) {
    const cap = match[1];
    if (cap === undefined) continue;
    if (/^\d+$/.test(cap)) continue; // pure-numeric → a quantity/price, not a code
    out.push(cap.toUpperCase());
  }
  return out;
}

/**
 * The spelled-out backstop (SPEC §16.4): until the §16.5 verifier ships, a draft
 * that pairs a number-word with a currency term within a short window is a
 * violation — crude, but fail-closed. Returns a human detail string, or null.
 */
export function spelledOutMoneyViolation(text: string): string | null {
  const WINDOW = 16;
  for (const match of text.matchAll(NUMBER_WORD_RE)) {
    const word = match[0];
    const i = match.index ?? 0;
    const around = text.slice(Math.max(0, i - WINDOW), i + word.length + WINDOW);
    if (CURRENCY_TERM_RE.test(around)) {
      return `spelled-out amount "${word}" paired with a currency term (prices must be quoted as digits from a tool result)`;
    }
  }
  return null;
}
