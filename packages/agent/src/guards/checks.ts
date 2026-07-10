/**
 * The §16.4 deterministic output guards — pure functions, ~1 ms, that CANNOT
 * hallucinate. They gate the flush of a factual draft: no unguarded token
 * reaches the customer. Each returns { ok: true } or a { violation, detail }.
 *
 *  - priceIntegrity : every money amount must trace to the SPECIFIC tool-result
 *    row it quotes (product/variant price, business fact, computed delivery) —
 *    not merely appear in the union. Catches product-B-price-onto-A laundering
 *    and outright fabrication; a spelled-out backstop is fail-closed (§16.4).
 *  - linkIntegrity  : every URL must originate from a tool result or the tenant
 *    domain allowlist; else it is an invented link.
 *  - commitmentLexicon : discount/refund/guarantee/free phrasing is allowed only
 *    when a matching fact or tool result backs it.
 *
 * These target exactly the failure modes that create client liability (§16.4).
 */
import {
  extractMoneyAmounts,
  spelledOutMoneyViolation,
} from "./money";
import {
  parseToolResults,
  type PricedRow,
  type ToolResultForGuard,
} from "./results";
import {
  extractUrls,
  hostAllowed,
  hostOf,
  normalizeHost,
  normalizeUrl,
} from "./urls";

export type { ToolResultForGuard, PricedRow } from "./results";

/** The uniform guard verdict (SPEC §16.4). `violation` is a stable code; `detail` is human-readable. */
export type GuardResult =
  | { ok: true }
  | { ok: false; violation: string; detail: string };

/** How far (chars) from an amount a product/zone name must sit to count as its attribution. */
const ATTRIBUTION_WINDOW = 80;

interface NearestLabel {
  label: string;
  dist: number;
}

/** The identifying label whose occurrence sits closest to `index`, within the window. */
function nearestLabel(
  lowerText: string,
  index: number,
  rows: readonly PricedRow[],
): NearestLabel | null {
  const labels = new Set<string>();
  for (const row of rows) for (const label of row.labels) labels.add(label);

  let best: NearestLabel | null = null;
  for (const label of labels) {
    if (label.length < 3) continue;
    let from = 0;
    for (;;) {
      const pos = lowerText.indexOf(label, from);
      if (pos === -1) break;
      const end = pos + label.length;
      const dist = end <= index ? index - end : pos >= index ? pos - index : 0;
      if (best === null || dist < best.dist) best = { label, dist };
      from = end;
    }
  }
  return best !== null && best.dist <= ATTRIBUTION_WINDOW ? best : null;
}

/**
 * Price integrity (SPEC §16.4). Every money amount in the draft must (1) appear
 * somewhere in the tool results and (2) if it is attributed to a specific
 * product/zone name, that named row's price(s) must actually include it.
 */
export function priceIntegrity(
  draft: string,
  toolResults: readonly ToolResultForGuard[],
): GuardResult {
  const spelled = spelledOutMoneyViolation(draft);
  if (spelled !== null) {
    return { ok: false, violation: "price_spelled_out", detail: spelled };
  }

  const { rows, union } = parseToolResults(toolResults);
  const lower = draft.toLowerCase();

  // Product/zone names from this turn's tool results let the extractor also flag
  // a BARE product-magnitude integer next to a name ("the Aurora lamp is 199" —
  // no symbol, no cents), which would otherwise slip past currency detection.
  const labels: string[] = [];
  for (const row of rows) for (const label of row.labels) labels.push(label);

  for (const hit of extractMoneyAmounts(draft, labels.length > 0 ? { labels } : undefined)) {
    if (!union.has(hit.amount)) {
      return {
        ok: false,
        violation: "price_unbacked",
        detail: `the amount "${hit.amount}" is not present in any current-turn tool result`,
      };
    }
    const near = nearestLabel(lower, hit.index, rows);
    if (near !== null) {
      const named = rows.filter((r) => r.labels.includes(near.label));
      if (named.length > 0 && !named.some((r) => r.amounts.has(hit.amount))) {
        return {
          ok: false,
          violation: "price_laundered",
          detail: `the amount "${hit.amount}" is attributed to "${near.label}", whose tool-result price(s) do not include it`,
        };
      }
    } else {
      // No product/zone name within the window of this amount. In a MULTI-row
      // union that's the laundering hole §16.4 warns about: the number is present
      // somewhere but bound to nothing — product B's price can be quoted for
      // product A. Fail closed unless the amount belongs to a row whose label the
      // reply actually names (plausible attribution). A single labeled row (or a
      // fact with no label) has nothing to launder, so it passes.
      const labeledRows = rows.filter((r) => r.labels.length > 0);
      if (labeledRows.length > 1) {
        const bearing = rows.filter((r) => r.amounts.has(hit.amount));
        const anyNamed = bearing.some((r) =>
          r.labels.some((l) => l.length >= 3 && lower.includes(l)),
        );
        if (bearing.length > 0 && !anyNamed) {
          return {
            ok: false,
            violation: "price_unattributed",
            detail: `the amount "${hit.amount}" is not attributed to any product named in the reply (possible cross-product price)`,
          };
        }
      }
    }
  }
  return { ok: true };
}

/**
 * Link integrity (SPEC §16.4). Every URL must originate from a tool result or
 * the tenant domain allowlist. `allowedDomains` is the tenant's own domains.
 */
export function linkIntegrity(
  draft: string,
  toolResults: readonly ToolResultForGuard[],
  allowedDomains: readonly string[] = [],
): GuardResult {
  const draftUrls = extractUrls(draft);
  if (draftUrls.length === 0) return { ok: true };

  const { urls, hosts } = parseToolResults(toolResults);
  const allowed = new Set(allowedDomains.map(normalizeHost).filter((d) => d !== ""));

  for (const raw of draftUrls) {
    const host = hostOf(raw);
    if (host === null) continue; // not a resolvable URL — nothing to fabricate
    const normalized = normalizeUrl(raw);
    if (normalized !== null && urls.has(normalized)) continue; // exact tool-result URL
    if (hostAllowed(host, hosts)) continue; // same host as a tool-result URL
    if (hostAllowed(host, allowed)) continue; // tenant domain allowlist
    return {
      ok: false,
      violation: "link_unbacked",
      detail: `the link "${raw}" is not from a tool result or the tenant's domain allowlist`,
    };
  }
  return { ok: true };
}

interface CommitmentCategory {
  name: string;
  draft: RegExp;
  backed: (blob: string, hasCompareAtPrice: boolean) => boolean;
}

const COMMITMENT_CATEGORIES: CommitmentCategory[] = [
  {
    name: "discount",
    draft:
      /\b(discount|coupon|promo(?:\s?code)?|voucher|on sale|markdown)\b|\d+\s?%\s?off|\bpercent off\b/i,
    backed: (blob, hasCompareAtPrice) =>
      hasCompareAtPrice ||
      /discount|coupon|promo|voucher|on sale|\bsale\b|% ?off|percent off|markdown/i.test(blob),
  },
  {
    name: "refund",
    draft: /\b(refund|money[-\s]?back|reimburse|reimbursement)\b/i,
    backed: (blob) => /refund|money[-\s]?back|reimburse|\breturn(s|ed|ing)?\b/i.test(blob),
  },
  {
    name: "guarantee",
    draft: /\b(guarantee|guaranteed|warranty|warranties)\b/i,
    backed: (blob) => /guarantee|warrant/i.test(blob),
  },
  {
    name: "free",
    draft: /\bfree (?:shipping|delivery|returns?)\b/i,
    backed: (blob) => /free (?:shipping|delivery|return)/i.test(blob),
  },
];

/**
 * Commitment lexicon (SPEC §16.4). Discount/refund/guarantee/free phrasing is a
 * violation unless a matching fact or tool result backs it (a markdown, a
 * refund/return policy chunk, a warranty mention, a free-delivery zone).
 */
export function commitmentLexicon(
  draft: string,
  toolResults: readonly ToolResultForGuard[],
): GuardResult {
  const { valueBlob, hasCompareAtPrice } = parseToolResults(toolResults);
  for (const category of COMMITMENT_CATEGORIES) {
    if (category.draft.test(draft) && !category.backed(valueBlob, hasCompareAtPrice)) {
      return {
        ok: false,
        violation: `commitment_${category.name}`,
        detail: `the reply makes a ${category.name} commitment with no backing tool result or business fact`,
      };
    }
  }
  return { ok: true };
}

export interface OutputGuardContext {
  toolResults: readonly ToolResultForGuard[];
  allowedDomains?: readonly string[];
}

/**
 * Run all three §16.4 guards in order and return the FIRST violation (or ok).
 * The run loop uses this to gate a factual draft's flush.
 */
export function runOutputGuards(
  draft: string,
  ctx: OutputGuardContext,
): GuardResult {
  const price = priceIntegrity(draft, ctx.toolResults);
  if (!price.ok) return price;
  const link = linkIntegrity(draft, ctx.toolResults, ctx.allowedDomains ?? []);
  if (!link.ok) return link;
  const commitment = commitmentLexicon(draft, ctx.toolResults);
  if (!commitment.ok) return commitment;
  return { ok: true };
}

/**
 * The §4 smalltalk tripwire: a "smalltalk" stream that emits a digit or currency
 * symbol is by definition misclassified (a real answer needs evidence) — the run
 * loop reroutes it through the guarded factual path. Tool calls are structurally
 * impossible on the smalltalk path (no tools are passed), so this covers the
 * remaining signal.
 */
export const SMALLTALK_TRIPWIRE_RE = /[\d$€£₾]/;

/**
 * A commitment/discount/refund/guarantee/free phrase, drawn from the SAME lexicon
 * the §16.4 commitment guard uses. A "smalltalk" turn is supposed to carry zero
 * business facts, so any such phrase is unbacked by construction on this path —
 * hence a tripwire signal, closing the gap where an unbacked commitment with no
 * digit ("Sure, I'll throw in free shipping!") streamed unguarded.
 */
export const SMALLTALK_COMMITMENT_RE = new RegExp(
  COMMITMENT_CATEGORIES.map((c) => c.draft.source).join("|"),
  "i",
);

/**
 * True when a "smalltalk"-classified draft must be rerouted through the guarded
 * factual path: it emits a digit/currency symbol (a real answer needs evidence)
 * OR an unbacked commitment phrase (discount/refund/guarantee/free) — either is
 * proof the classifier was wrong. As wide as the guard battery, not just digits.
 */
export function smalltalkTripped(text: string): boolean {
  return SMALLTALK_TRIPWIRE_RE.test(text) || SMALLTALK_COMMITMENT_RE.test(text);
}
