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

/**
 * Extract every money amount from arbitrary text. A numeric token counts as
 * money when it is currency-adjacent OR money-shaped (a trailing 2-decimal
 * group). Bare integers ("size 42", "2 days") are ignored. Each hit carries the
 * canonical amount and its position.
 */
export function extractMoneyAmounts(text: string): MoneyHit[] {
  const hits: MoneyHit[] = [];
  for (const match of text.matchAll(NUMBER_TOKEN_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    const end = index + token.length;
    const isMoney =
      currencyBefore(text, index) || currencyAfter(text, end) || isMoneyShaped(token);
    if (!isMoney) continue;
    const canonical = canonicalMoney(token);
    if (canonical !== null) hits.push({ amount: canonical, index });
  }
  return hits;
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
