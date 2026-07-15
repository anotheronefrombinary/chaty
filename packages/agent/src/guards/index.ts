/**
 * @chaty/agent/guards — the §16.4 deterministic output guards (code, not AI).
 *
 * Pure string/number checks that gate the flush of a factual draft: prices must
 * trace to the specific tool-result row they quote, links must originate from a
 * tool result or the tenant allowlist, and commitment phrasing must be backed.
 * Plus the §4 smalltalk tripwire helper. These cannot hallucinate — they are the
 * anti-liability layer the prompt merely requests and the architecture enforces.
 */
export {
  priceIntegrity,
  linkIntegrity,
  commitmentLexicon,
  discountPercentIntegrity,
  couponCodeIntegrity,
  disclosureIntegrity,
  runOutputGuards,
  smalltalkTripped,
  NORMALIZED_CONSTITUTION,
  SMALLTALK_TRIPWIRE_RE,
  SMALLTALK_COMMITMENT_RE,
  type GuardResult,
  type OutputGuardContext,
  type ToolResultForGuard,
  type PricedRow,
} from "./checks";
export {
  canonicalMoney,
  extractMoneyAmounts,
  extractDiscountPercents,
  extractCouponCodeCandidates,
  spelledOutMoneyViolation,
  type MoneyHit,
  type DiscountPercentHit,
  type ExtractMoneyOptions,
  CURRENCY_SYMBOLS,
} from "./money";
export {
  extractUrls,
  hostOf,
  hostAllowed,
  normalizeHost,
  normalizeUrl,
} from "./urls";
export {
  parseToolResults,
  type ParsedToolResults,
} from "./results";
