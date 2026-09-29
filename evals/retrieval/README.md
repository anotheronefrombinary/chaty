# Retrieval evals (SPEC §7.4) — harness v0

Retrieval-only checks, tracked separately from final-answer quality: for every
eval question the expected document must appear in `searchKnowledge`'s top 8
(hit@8), and absent-answer traps must come back `{ found: false }` (the §7.2
stage-3 confidence gate / §16.6 contract).

**Re-run after every re-crawl, chunking change, embedding-model change, or
threshold change** (`packages/core/src/knowledge/config.ts`). Alert on
per-tenant hit-rate drops.

## Running

```bash
# from the repo root — tsx comes from @chaty/core's devDependencies
pnpm --filter @chaty/core exec tsx ../../evals/run-retrieval.ts

# a different case file / stricter threshold
pnpm --filter @chaty/core exec tsx ../../evals/run-retrieval.ts retrieval/cases.acme.json
EVAL_HIT_THRESHOLD=1 pnpm --filter @chaty/core exec tsx ../../evals/run-retrieval.ts
```

The script (idempotently) re-seeds one dedicated dev-db tenant per case file
(`tenantSlug`, default `eval-retrieval-acme`) — wipe-and-reload of its
documents/chunks on every run, all inside `withTenant` on the RLS-bound app
role. Exit codes: `0` pass, `1` hit rate under `EVAL_HIT_THRESHOLD`
(default 0.9) or any trap leaked, `2` crash/config error.

## Case files

JSON, not YAML, on purpose — no new dependency (`cases.acme.json`):

```jsonc
{
  "tenantSlug": "eval-retrieval-acme",
  "corpus": [ { "title": "...", "url": "https://…", "chunks": ["…"] } ],
  "cases": [
    // answerable: expected doc (and optionally a substring) in the top 8
    { "id": "…", "query": "…", "expect": { "documentTitle": "…", "contentSubstring": "…" } },
    // absent-answer trap: the gate MUST return found:false
    { "id": "…", "query": "…", "expect": { "found": false } }
  ]
}
```

Per-tenant files are `cases.<tenant>.json`; add one per design partner with
their real questions in the languages their customers actually use (§9).

## The fake-embeddings caveat (read before trusting numbers)

While `EMBEDDINGS_PROVIDER=fake` (no provider key on this box yet), vectors
are deterministic hash noise: the **vec arm only matches byte-identical
text** (sim 1.0) and contributes nothing else, so the fts arm carries every
non-exact case. Consequences for authoring cases today:

- answerable queries must share **exact word forms** with one chunk —
  `plainto_tsquery` on the `'simple'` config ANDs every token and does not
  stem (`refund` ≠ `refunds`);
- one exact-text case is included to pin the vec arm end-to-end;
- scores are a **regression rail**, not a retrieval-quality measurement.

When the litellm provider + model are frozen (§17.1): re-balance this set
toward paraphrase / transliterated / code-switched queries, run the threshold
calibration (~50 labeled answerable/unanswerable queries, pick ≥95% precision
on "answered"), and update `config.ts` — its defaults are explicitly marked
pre-calibration.

## What product-recall evals cover (also §7.4)

Product search has its own recall tests at
`packages/core/src/products/search.test.ts` (OR+prefix tsquery AND-trap,
misspelled-name `word_similarity` arm, blended ranking, `inStockOnly` EXISTS
guard). A standalone product-recall eval file per tenant lands with the agent
tool (week 3), same shape as above.

### v1.3 translated-name search parity (§5/§8)

The "translated-name golden" — a product found by searching its per-locale
**translated** name — is pinned as a core test in
`packages/core/src/translations/service.test.ts` (case (f): seed a `ka` name
translation, then `listProducts({ search: <translated name> })` returns the
product via the `catalog_translations` EXISTS arm). The retrieval evals here
cover the knowledge base, not products, so run-retrieval stays untouched.
