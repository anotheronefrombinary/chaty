/**
 * Retrieval configuration — SPEC §7.2 stage-2 distance floor + stage-3
 * confidence gate thresholds, and the §7.2 context budget.
 *
 * ┌─────────────────────────────────────────────────────────────────────┐
 * │ ALL DEFAULTS BELOW ARE PRE-CALIBRATION PLACEHOLDERS.                │
 * │                                                                     │
 * │ SPEC §17.1: the real values come from a calibration set (~50       │
 * │ labeled answerable/unanswerable queries, sweep thresholds, pick    │
 * │ ≥95% precision on "answered") run against REAL embeddings — this   │
 * │ box currently runs EMBEDDINGS_PROVIDER=fake, whose vectors are     │
 * │ deterministic hash noise: cosine similarity is ~1.0 for identical  │
 * │ text and ~0.0 (±0.03) for everything else, so no threshold sweep   │
 * │ against them is meaningful for the vec arm. Re-calibrate (and      │
 * │ re-visit maxDistance) the moment the litellm provider + model are  │
 * │ frozen, and again on every embedding/chunking change.              │
 * └─────────────────────────────────────────────────────────────────────┘
 *
 * Env overrides (optional, validated) exist so calibration can land as
 * config, not code: KNOWLEDGE_MAX_DISTANCE, KNOWLEDGE_SIM_THRESHOLD,
 * KNOWLEDGE_FTS_THRESHOLD, KNOWLEDGE_FTS_LATIN_THRESHOLD.
 */
import { z } from "zod";

export interface KnowledgeSearchConfig {
  /**
   * §7.2 vec-CTE distance floor: chunks with cosine DISTANCE ≥ this never
   * enter fusion, so "nearest of nothing" can't rank #1. Pre-calibration
   * default 0.75 (≙ similarity 0.25) — text-embedding-3-class models put
   * unrelated pairs around distance 0.8–1.0.
   */
  maxDistance: number;
  /**
   * §7.2 stage-3 gate, vec arm: best ABSOLUTE cosine similarity
   * (max(vec.sim), never the rank-only RRF sum) must reach this for the
   * vector arm to count as confident. Pre-calibration default 0.35.
   */
  simThreshold: number;
  /**
   * §7.2 stage-3 gate, fts arm: best ts_rank must reach this for the
   * full-text arm to count as confident. Unweighted single-lexeme plainto
   * matches rank 0.0607927 on the 'simple' config, so 0.05 ≈ "at least one
   * real lexeme matched". Pre-calibration default.
   */
  ftsThreshold: number;
  /**
   * §7.2 stage-3 gate, fts_latin (romanized) arm: best ts_rank must reach
   * this for the romanized full-text arm to count as confident. NOT the same
   * scale as `ftsThreshold` — chaty_search_tsquery is an OR-of-PREFIX query
   * (loose) vs. the plain arm's AND-of-exact plainto_tsquery (strict), so
   * reusing ftsThreshold would loosen the gate for every tenant/query (see
   * commit e8675bc review). Independently tunable via
   * KNOWLEDGE_FTS_LATIN_THRESHOLD. Measured on chaty_test (2026-07-24): a
   * genuine single-occurrence transliteration match (Georgian chunk
   * romanizing to "dildo vibratori", query "dildo") ranks 0.0607927 — the
   * same floor as ANY single-term/single-occurrence prefix match, genuine or
   * not (ts_rank's default normalization does not weigh document length or
   * lexeme identity). A short-fragment prefix match repeated twice in one
   * chunk ("day" → "days" ×2) ranks HIGHER, ~0.0760. Default 0.06 sits
   * between the old shared 0.05 and the genuine floor: it keeps genuine
   * single-occurrence matches passing and rejects weak partial multi-term
   * OR matches (~0.03–0.04), but — DOCUMENTED CONCERN — it cannot reject a
   * single-occurrence short-fragment match like the reviewer's "day"/"days"
   * case, because that ties EXACTLY with the genuine floor (0.0607927 both);
   * no scalar ts_rank threshold can separate them. Closing that gap needs a
   * different signal (e.g. minimum matched-token length, occurrence-aware
   * scoring) — out of scope for this fix, flagged for follow-up.
   */
  ftsLatinThreshold: number;
  /** §7.2 final LIMIT — at most this many chunks are returned. */
  maxChunks: number;
  /**
   * §7.2 "~2,000 tokens" injected-context cap (js-tiktoken estimate).
   * Applied by truncating the TAIL of the chunk list — chunk content is
   * never cut mid-text.
   */
  maxContextTokens: number;
}

/** PRE-CALIBRATION defaults — see the header box; do not tune casually. */
export const PRE_CALIBRATION_DEFAULTS: KnowledgeSearchConfig = {
  maxDistance: 0.75,
  simThreshold: 0.35,
  ftsThreshold: 0.05,
  ftsLatinThreshold: 0.06,
  maxChunks: 8,
  maxContextTokens: 2000,
};

const overridesSchema = z.object({
  KNOWLEDGE_MAX_DISTANCE: z.coerce.number().gt(0).lte(2).optional(),
  KNOWLEDGE_SIM_THRESHOLD: z.coerce.number().gte(-1).lte(1).optional(),
  KNOWLEDGE_FTS_THRESHOLD: z.coerce.number().gte(0).optional(),
  KNOWLEDGE_FTS_LATIN_THRESHOLD: z.coerce.number().gte(0).optional(),
});

/**
 * Resolve the retrieval config: pre-calibration defaults + validated env
 * overrides. Read at call time (no module-load caching), matching the
 * embeddings client's configuration style.
 */
export function getKnowledgeSearchConfig(
  env: Record<string, string | undefined> = process.env,
): KnowledgeSearchConfig {
  const parsed = overridesSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `invalid knowledge search configuration: ${z.prettifyError(parsed.error)}`,
    );
  }
  return {
    ...PRE_CALIBRATION_DEFAULTS,
    ...(parsed.data.KNOWLEDGE_MAX_DISTANCE !== undefined && {
      maxDistance: parsed.data.KNOWLEDGE_MAX_DISTANCE,
    }),
    ...(parsed.data.KNOWLEDGE_SIM_THRESHOLD !== undefined && {
      simThreshold: parsed.data.KNOWLEDGE_SIM_THRESHOLD,
    }),
    ...(parsed.data.KNOWLEDGE_FTS_THRESHOLD !== undefined && {
      ftsThreshold: parsed.data.KNOWLEDGE_FTS_THRESHOLD,
    }),
    ...(parsed.data.KNOWLEDGE_FTS_LATIN_THRESHOLD !== undefined && {
      ftsLatinThreshold: parsed.data.KNOWLEDGE_FTS_LATIN_THRESHOLD,
    }),
  };
}
