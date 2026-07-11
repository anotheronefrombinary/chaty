/**
 * Per-reply cost ESTIMATE for messages.cost_usd (SPEC §5.4 / §5.6 / §14.7).
 *
 * The widget reply path (apps/web chat handler → saveAssistantMessage) writes
 * messages.cost_usd the instant a vetted reply lands, so the granular per-reply
 * spend exists the moment it happens — feeding the §5.4 adaptive-budget p95, the
 * §14.7 spend-anomaly alarm's CURRENT (not-yet-reconciled) day, and the platform
 * margin dashboard.
 *
 * This is deliberately an ESTIMATE, not an invoice: it prices the MAIN
 * completion's token usage against a static list-price table and ignores the
 * per-reply ancillary calls (query rewrite, smalltalk classifier, guard
 * regenerations, the tenant's query embeddings) that ride the same tenant key.
 * The nightly reconcile leg-2 (reconcile.ts) overwrites the DAILY rollup
 * (tenant_daily.cost_usd) with LiteLLM's TRUE per-tenant spend, so every §14.7
 * reader prefers the reconciled daily figure and falls back to this granular
 * estimate only for the live day. Documented as the internal estimate, reconciled
 * nightly — never surfaced to a customer.
 *
 * Prices are OpenAI list prices in USD per 1,000 tokens (as of 2026-07):
 *   gpt-4o-mini  $0.00015 in / $0.0006  out  ($0.15 / $0.60 per 1M)
 *   gpt-4o       $0.0025  in / $0.01    out  ($2.50 / $10.00 per 1M)
 * The math runs in integer micro-USD (1e-6 USD — the scale of messages.cost_usd,
 * numeric(10,6)) so the estimate never does float arithmetic on money (iron rule
 * 6 / SPEC §3): tokens (integer) × price (integer µ$ per 1M tokens).
 */

export interface ModelPrice {
  /** USD per 1,000 prompt (input) tokens. */
  inputPer1kUsd: number;
  /** USD per 1,000 completion (output) tokens. */
  outputPer1kUsd: number;
}

/**
 * The static internal price table (§14.7). Keyed by the resolved, allowlisted
 * model id (agent's resolveModel/internalModel → run.debug.model.modelId). Extend
 * here when a new model joins the allowlist.
 */
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "gpt-4o-mini": { inputPer1kUsd: 0.00015, outputPer1kUsd: 0.0006 },
  "gpt-4o": { inputPer1kUsd: 0.0025, outputPer1kUsd: 0.01 },
};

/**
 * Model priced when a reply's model id isn't in MODEL_PRICES — mirrors the
 * agent's resolveModel unknown→DEFAULT_MODEL fallback (§5.4/§16.7) so an
 * unpriced/blank model still yields a defensible estimate rather than 0.
 */
export const DEFAULT_PRICED_MODEL = "gpt-4o-mini";

/** Resolve a price row for a model id (case-insensitive; family-substring fallback). */
export function priceForModel(modelId: string | null | undefined): ModelPrice {
  const id = (modelId ?? "").trim().toLowerCase();
  const exact = MODEL_PRICES[id];
  if (exact) return exact;
  // Tolerate provider-prefixed / suffixed ids (e.g. "openai/gpt-4o-mini").
  // Check the more specific family first ("gpt-4o-mini" contains "gpt-4o").
  if (id.includes("gpt-4o-mini")) return MODEL_PRICES["gpt-4o-mini"]!;
  if (id.includes("gpt-4o")) return MODEL_PRICES["gpt-4o"]!;
  return MODEL_PRICES[DEFAULT_PRICED_MODEL]!;
}

export interface ReplyUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

/** USD/1k → integer micro-USD ($1e-6) per 1,000,000 tokens (keeps the cost math integer-only). */
function microUsdPerMillionTokens(per1kUsd: number): number {
  // per1kUsd USD / 1k tokens × 1e6 µ$/USD × 1000 (1k→1M) = per1kUsd × 1e9.
  return Math.round(per1kUsd * 1e9);
}

/** Integer micro-USD → a numeric(10,6) USD string, no float formatting. */
function microUsdToUsdString(microUsd: number): string {
  const m = Math.max(0, Math.round(microUsd));
  const whole = Math.trunc(m / 1_000_000);
  const frac = (m % 1_000_000).toString().padStart(6, "0");
  return `${whole}.${frac}`;
}

/**
 * Estimated USD cost of one assistant reply, as a numeric(10,6) money STRING for
 * messages.cost_usd — or null when the model reported no usage at all (the reply
 * stays unpriced, i.e. cost_usd NULL, so nightly reconcile / the readers skip it).
 * The estimate is intentionally the main-completion cost only (§14.7); leg-2
 * reconciles the true daily spend.
 */
export function estimateReplyCostUsd(
  modelId: string | null | undefined,
  usage: ReplyUsage,
): string | null {
  const hasIn = typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens);
  const hasOut = typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens);
  if (!hasIn && !hasOut) return null;

  const inTok = hasIn ? Math.max(0, Math.trunc(usage.inputTokens as number)) : 0;
  const outTok = hasOut ? Math.max(0, Math.trunc(usage.outputTokens as number)) : 0;

  const price = priceForModel(modelId);
  const inMicroPerMTok = microUsdPerMillionTokens(price.inputPer1kUsd);
  const outMicroPerMTok = microUsdPerMillionTokens(price.outputPer1kUsd);

  const microUsd = Math.round((inTok * inMicroPerMTok + outTok * outMicroPerMTok) / 1_000_000);
  return microUsdToUsdString(microUsd);
}
