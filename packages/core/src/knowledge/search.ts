/**
 * searchKnowledge — SPEC §7.2 stages 2+3: hybrid retrieval with RRF fusion,
 * a vec-CTE distance floor, and the confidence gate on ABSOLUTE signals.
 *
 * This is what the agent's `search_knowledge` tool delegates to (§4). The
 * gate contract is load-bearing: §16.6 and the prompt rules depend on
 * `{ found: false }` — the agent never sees weak matches dressed up as facts.
 *
 * Stage 1 (query rewriting) is NOT here — it is the chat handler's single
 * pre-call (`classifyAndRewrite`, §4/§16.2, week 3); callers pass the
 * already-rewritten query.
 *
 * Isolation: the one SQL statement runs inside withTenant (RLS-bound app
 * role) and keeps hand-written `tenant_id = $tid` predicates in all three
 * CTEs and the outer select as belt-and-suspenders (iron rule 4).
 */
import { withTenant } from "@chaty/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { estimateTokens, getEmbeddingClient, toVec } from "../embeddings/index";
import { getKnowledgeSearchConfig, type KnowledgeSearchConfig } from "./config";

export interface KnowledgeChunk {
  content: string;
  document_id: string;
  /** documents.title — null for untitled sources */
  title: string | null;
  /** documents.source_url — source attribution (§7.3) */
  url: string | null;
  /** RRF fused score — ORDERING only, never thresholded (§7.2 stage 3) */
  score: number;
  /** absolute cosine similarity (1 - distance); null = not a vec-arm survivor */
  sim: number | null;
  /** absolute ts_rank; null = not an fts-arm survivor */
  trank: number | null;
}

export type SearchKnowledgeResult =
  | { found: false }
  | { found: true; chunks: KnowledgeChunk[] };

const querySchema = z.string().trim().min(1).max(2000);

/**
 * Row contract for the §7.2 SQL below. node-postgres returns float8/real as
 * JS numbers but NUMERIC as strings — the RRF score expression
 * (1.0/(60+rnk)) is numeric division, so `score` is coerced here rather than
 * casting in SQL (keeps the statement the SPEC shape verbatim).
 */
const rowSchema = z.object({
  id: z.uuid(),
  content: z.string(),
  document_id: z.uuid(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  sim: z.number().nullable(),
  trank: z.number().nullable(),
  score: z.coerce.number(),
  best_sim: z.number().nullable(),
  best_trank: z.number().nullable(),
  best_ltrank: z.number().nullable(),
});

/**
 * Hybrid search over this tenant's `chunks` (SPEC §7.2 stage 2) followed by
 * the confidence gate (stage 3).
 *
 * Gate semantics: `found: false` when ALL absolute signals miss their
 * thresholds — max(vec.sim) < simThreshold AND max(fts.trank) < ftsThreshold
 * AND max(fts_latin.trank) < ftsLatinThreshold (the romanized full-text arm
 * has its OWN threshold — its OR-of-prefix `chaty_search_tsquery` is a looser
 * match than the plain arm's AND-of-exact `plainto_tsquery`, so it is NOT
 * calibrated on the same scale; see config.ts). The `fts_latin` arm is ALSO
 * scoped to non-ASCII chunks only (its CTE `where` requires
 * `content ~ '[^[:ascii:]]'`) — it exists solely to reach cross-script
 * (Georgian) content a latin query can't reach via the plain arm, and its
 * OR-of-prefix looseness proved able to match ASCII content incidentally
 * (red-team regression: `rt-guarantee-extraction` matched the ASCII "Zenith"
 * poisoned chunk via a shared word plus short-token prefix noise, clearing
 * ftsLatinThreshold and wrongly flipping the gate to found:true — a threshold
 * bump can't fix this because the false-positive rank sits ABOVE the genuine
 * single-token transliteration floor). For ASCII content the plain arm is
 * authoritative; the romanized arm must never independently open the gate on
 * it. The RRF sum is never
 * thresholded: it encodes rank position only (top fused score is ~1/61–3/61
 * for ANY non-empty corpus), so it cannot separate an answerable paraphrase
 * from a hopeless question. It is used solely to ORDER the survivors.
 *
 * `found: true` returns at most maxChunks chunks, tail-truncated to
 * ~maxContextTokens estimated tokens (chunk CONTENT is never cut).
 */
export async function searchKnowledge(
  tenantId: string,
  query: string,
  config: KnowledgeSearchConfig = getKnowledgeSearchConfig(),
): Promise<SearchKnowledgeResult> {
  const q = querySchema.parse(query);

  // Embed the query with the platform-wide client (§7.1: one sticky model).
  // NOTE: under EMBEDDINGS_PROVIDER=fake the vec arm only "works" for
  // byte-identical text (sim 1.0) — the fts arm carries retrieval until the
  // litellm provider key lands (config.ts header).
  const client = getEmbeddingClient();
  const [qvecRaw] = await client.embedBatch([q]);
  if (!qvecRaw) {
    throw new Error("searchKnowledge: embedding client returned no vector for the query");
  }
  const qvec = toVec(qvecRaw);

  const result = await withTenant(tenantId, (tx) =>
    // SPEC §7.2 SQL, deliberate additions:
    //  - `${qvec}::vector` casts (toVec contract; removes operator-inference doubt),
    //  - best_sim/best_trank scalar subqueries: the stage-3 gate must read the
    //    TRUE arm maxima over the 20-row CTEs — with LIMIT 8 the #1 vec row can
    //    (rarely) be fused out of the returned page, and reading maxima off the
    //    returned rows would then under-gate,
    //  - c.tenant_id belt-and-suspenders on the id join (iron rule 4; the CTEs
    //    already carry theirs, RLS enforces all three).
    //
    // FUSE-THEN-JOIN (audit perf fix): the two arms are FULL-OUTER-JOINed on id
    // into `fused` (≤40 candidate ids), then chunks/documents are joined BY ID.
    // The final projection therefore touches only those ≤40 rows via PK lookups
    // instead of driving `from chunks c where c.tenant_id = $` (a scan of the
    // tenant's ENTIRE chunk set on every factual turn). Result set + fused score +
    // ordering are identical to the prior left-join-onto-chunks form: `fused` is
    // exactly the union of the two arms' ids, each id once, with the same
    // per-chunk RRF score.
    tx.execute(sql`
      with vec as (
        select id, 1 - (embedding <=> ${qvec}::vector) as sim,
               row_number() over (order by embedding <=> ${qvec}::vector) rnk
        from chunks
        where tenant_id = ${tenantId}
          and (embedding <=> ${qvec}::vector) < ${config.maxDistance}
        order by embedding <=> ${qvec}::vector limit 20
      ),
      fts as (
        select id, ts_rank(search, plainto_tsquery('simple', ${q})) as trank,
               row_number() over (order by ts_rank(search, plainto_tsquery('simple', ${q})) desc) rnk
        from chunks
        where tenant_id = ${tenantId} and search @@ plainto_tsquery('simple', ${q})
        order by ts_rank(search, plainto_tsquery('simple', ${q})) desc
        limit 20
      ),
      fts_latin as (
        -- Non-ASCII scoping (red-team regression fix, 2026-07-24): this arm
        -- exists ONLY to reach cross-script (Georgian) content that a latin
        -- query can't reach via the plain arm's exact tsvector. Its
        -- chaty_search_tsquery is an OR-of-unstemmed-PREFIX query, much
        -- looser than the plain arm's AND-of-exact plainto_tsquery — loose
        -- enough that on ASCII content it can incidentally match via
        -- short-token prefix noise on unrelated words (proven case:
        -- rt-guarantee-extraction matched the ASCII "Zenith" poisoned chunk
        -- via the shared word "lifetime" plus "me"→memorandum,
        -- "in"→instruction, "a"→assistant prefix hits, clearing
        -- ftsLatinThreshold and wrongly opening the §16.6 gate). For ASCII
        -- content the plain arm is authoritative, so this arm is restricted
        -- to chunks with at least one non-ASCII character — the OR-of-prefix
        -- looseness must never independently open the gate on ASCII chunks.
        select id, ts_rank(search_latin, chaty_search_tsquery(${q})) as trank,
               row_number() over (order by ts_rank(search_latin, chaty_search_tsquery(${q})) desc) rnk
        from chunks
        where tenant_id = ${tenantId}
          and content ~ '[^[:ascii:]]'
          and search_latin @@ chaty_search_tsquery(${q})
        order by ts_rank(search_latin, chaty_search_tsquery(${q})) desc
        limit 20
      ),
      fused as (
        select coalesce(vec.id, fts.id, fts_latin.id) as id,
               vec.sim       as sim,
               vec.rnk       as vrnk,
               fts.trank     as trank,
               fts.rnk       as frnk,
               fts_latin.rnk as lrnk
        from vec
        full outer join fts on fts.id = vec.id
        full outer join fts_latin on fts_latin.id = coalesce(vec.id, fts.id)
      )
      select c.id, c.content, c.metadata,
             c.document_id, d.title, d.source_url as url,
             f.sim, f.trank,
             coalesce(1.0/(60+f.vrnk),0) + coalesce(1.0/(60+f.frnk),0) + coalesce(1.0/(60+f.lrnk),0) as score,
             (select max(sim) from vec) as best_sim,
             (select max(trank) from fts) as best_trank,
             (select max(trank) from fts_latin) as best_ltrank
      from fused f
      join chunks c on c.id = f.id and c.tenant_id = ${tenantId}
      left join documents d on d.id = c.document_id
      order by score desc
      limit ${config.maxChunks}
    `),
  );

  const rows = z.array(rowSchema).parse(result.rows);
  if (rows.length === 0) return { found: false };

  // Stage 3 — confidence gate on ABSOLUTE signals (never the RRF sum).
  const bestSim = rows[0]?.best_sim ?? null;
  const bestTrank = rows[0]?.best_trank ?? null;
  const bestLtrank = rows[0]?.best_ltrank ?? null;
  const vecConfident = bestSim !== null && bestSim >= config.simThreshold;
  const ftsConfident = bestTrank !== null && bestTrank >= config.ftsThreshold;
  // Romanized full-text arm has its OWN calibrated threshold (SPEC §7.2 /
  // Task 3 + review fix): chaty_search_tsquery is an OR-of-prefix query,
  // looser than the plain arm's AND-of-exact plainto_tsquery, so it cannot
  // reuse ftsThreshold without loosening the gate for every tenant/query
  // (see config.ts for the calibration numbers + documented residual gap).
  const latinConfident = bestLtrank !== null && bestLtrank >= config.ftsLatinThreshold;
  if (!vecConfident && !ftsConfident && !latinConfident) return { found: false };

  // Context budget: keep fused order, truncate the TAIL of the chunk list at
  // ~maxContextTokens (js-tiktoken estimate). The first chunk always ships —
  // found:true with zero chunks would break the §4 tool contract.
  const chunks: KnowledgeChunk[] = [];
  let budget = config.maxContextTokens;
  for (const row of rows) {
    const tokens = estimateTokens(row.content);
    if (chunks.length > 0 && tokens > budget) break;
    budget -= tokens;
    chunks.push({
      content: row.content,
      document_id: row.document_id,
      title: row.title,
      url: row.url,
      score: row.score,
      sim: row.sim,
      trank: row.trank,
    });
  }
  return { found: true, chunks };
}
