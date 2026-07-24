# Design — Agent search effectiveness & understanding (A–D)

- **Date:** 2026-07-15
- **Status:** Approved (design) → pending implementation plan
- **Author:** orchestrator (with founder)
- **Scope tag:** A–D of the 2026-07-14 Telegram-conversation diagnosis. E (`/start` terminal handoff), F (channel observability / reply-traces), G (per-tenant language defaults) are **out of scope** here and tracked as separate follow-up specs.

## 0. Reconciliation with v1.3 catalog-parity (added 2026-07-24)

The codebase evolved after this spec was drafted. v1.3 landed a multilingual layer that overlaps parts of this design — reconciled here; the plan is built against **current** code:

- **`catalog_translations`** (polymorphic, `text_tsv` generated `to_tsvector('simple',"text")`) + tenant `settings.locales` (≤10 BCP-47) + a `translations/` service (Google machine-translation `translateEntityDue`/`sweepTenantTranslations` + manual `putManualTranslation` + `getLocalizedFields`). `listProducts` search now OR-matches the source tsvector, source-only `word_similarity`, **and** every locale's translated-name `text_tsv` (`service.ts:1445-1459`), with a blended rank across them (`:1536-1544`).
- **Agent i18n:** `classifyAndRewrite` also returns a detected **`locale`** (`run.ts:388`); `MakeToolsContext.locale` (detected ?? tenant default) threads into tools; `search_products` **localizes result names/descriptions** via `getLocalizedFields` (`tools/index.ts:390`); `messages.detected_locale` persists per-reply language.

**Impact on this spec:**
- **A stays the real gap** — machine *translation* (Georgian→English/Russian) does not help a Georgian speaker typing **Latin** ("dildo", "qava"); romanization ≠ translation. Decision (2026-07-24): romanization lives in a **`search_latin` generated column on `products`/`chunks`** driven by an IMMUTABLE `chaty_romanize()` (chosen over a `catalog_translations` pseudo-locale: tenant-agnostic, no populate sweep, independent of the translation API key). Its arms slot **alongside** the existing translations arm in `listProducts`/`searchKnowledge`.
- **B shrinks** to a single change — `search_knowledge` still discards the model's query (`tools/index.ts:523`); the localization/catalog-context half is already built.
- **C unchanged** — no browse tool exists (`listCategories` hits are the CS-Cart adapter, unrelated).
- **D unchanged** — `classifyAndRewrite` is still history-blind (`run.ts:399`); `smalltalkTripped` already trips on digit/currency **and** commitment phrases (`checks.ts:586`), so the backstop only adds the availability/catalog-claim case + history-aware classify + order nudge.
- **G (language) is largely done** by v1.3 and remains out of scope.

## 1. Problem

A real 45-message Telegram thread (tenant "Chaty", conversation `03aaf0ec…`, a Georgian store whose one product is "დილდო" / 99 GEL / category "დილდოები") exposed that the agent **cannot search its own catalog** when customers write Georgian in **Latin transliteration**, and **cannot understand** open-ended or short mid-flow messages:

- **Contradictory availability.** `search_products` with a blank query (#3525) returned the product; the SAME category with `query:"dildo"` (#3546/#3548) returned "no products in this category". Root cause: `products.search` is `to_tsvector('simple', …)` over Georgian-script text and the fuzzy arm is `word_similarity(name, q)` (`products/service.ts:635-642`); Latin "dildo" shares ~0 trigrams with "დილდო" and no `'simple'` token → 0 rows. There is **no transliteration / unaccent anywhere** (`products/normalize.ts`). A blank query merely drops the filter, so "it worked" was an accident.
- **RAG searches the customer's literal words, not what the agent reasons to search.** `search_knowledge` **discards** the model's `query` argument and forces the pre-computed `ctx.searchQuery` (`tools/index.ts:301`); that rewrite is produced by a **history-blind, business-blind** pre-call (`run.ts:375`, only the current message).
- **No browse affordance.** "What do you sell?" ("ras yidit vafshe?") has no path — the agent keyword-searches filler words (even a swear, "ბლიად", #3523) → "can't find <junk>".
- **Ordering never fires.** "შეკვეთა მინდა" + quantity "9" (#3526/#3528) → "contact the team" (#3529); `preview_order` never ran. The order tools ARE wired on Telegram (`runner.ts:61`, same `makeTools` as widget). The bare "9" was classified as smalltalk by the history-blind pre-call and routed to the **tool-less** path (`run.ts:681`) where `preview_order` does not exist.
- **Ungrounded claim leaked via the smalltalk path.** #3542 "ჩვენ გვაქვს დილდოები" (we have dildos) shipped with **no tool call** (tok 1198/30) — a §16.1 truth-boundary leak, because the smalltalk tripwire (`guards/checks.ts:499`) only trips on digits/currency in the draft.

## 2. Goals / Non-goals

**Goals**
1. Product & knowledge **lexical** search match across Latin ↔ Georgian scripts and tolerate typos — deterministically, with **zero model/credit cost**.
2. The agent decides **what** to search (AI-driven), informed by the store's category shape.
3. "What do you sell?" returns a real catalog overview.
4. Short/context-dependent turns ("9", "yes", "ki") route to the tools path so ordering can proceed; no ungrounded claim escapes via the smalltalk path.

**Non-goals (this spec)**
- Semantic/vector search for **products** (embeddings) — deferred; the deterministic backbone is chosen first. Knowledge keeps its existing vector arm unchanged.
- E: `/start` command interception + non-terminal handoff. F: reply-traces/cost on channel paths. G: per-tenant language setting. (Separate specs.)
- Any change to the credit/charging model.

## 3. Decisions (resolved during brainstorming)

- **Matching = DB-native transliteration + trigram fuzzy** (not embeddings, not per-turn LLM normalization). Rationale: zero credit cost, deterministic, always available even if LiteLLM is down, guard-friendly.
- **Query brain = AI-driven + catalog-aware.** Stop force-overriding the retrieval query; give the model the category map + conversation context. Keep forced-retrieval-before-answer (§16.2) so grounding is unchanged.
- **Romanization lives once, in SQL** (an IMMUTABLE function), so index-side (generated column) and query-side can never drift. No parallel TS implementation of the mapping.
- **Knowledge vector arm stays on the original query text** (multilingual embeddings); only a romanized **lexical** arm is added.

## 4. Architecture

### 4.0 The spine — `chaty_romanize(text)`
A single IMMUTABLE SQL function: lowercases, maps each Georgian letter to its national-system Latin form (1:1 letters via `translate()`; multi-char via chained `replace()` — ღ→gh, შ→sh, ჩ→ch, ძ→dz, ჭ→ch, ხ→kh, ჟ→zh, and ც/წ→ts), and passes Latin/digits through unchanged. Deterministic and side-effect-free → usable in generated columns and expression indexes. Idempotent on already-Latin input. `chaty_app` needs `EXECUTE` (PUBLIC default suffices).

### 4.1 Component A — transliteration-aware matching
**`packages/db` (new migration, forward-only):**
- `CREATE FUNCTION chaty_romanize(text) RETURNS text … IMMUTABLE`.
- `products`: `ALTER TABLE … ADD COLUMN search_latin tsvector GENERATED ALWAYS AS (to_tsvector('simple', chaty_romanize(coalesce(name,'')||' '||coalesce(brand,'')||' '||coalesce(description,'')||' '||coalesce(category,'')))) STORED;` + `CREATE INDEX products_search_latin_idx … gin(search_latin);` + expression trigram index `CREATE INDEX products_name_latin_trgm … gin (chaty_romanize(name) gin_trgm_ops);`
- `chunks`: same `search_latin` generated column + `chunks_search_latin_idx` GIN.
- RLS: both tables already `ENABLE`+`FORCE` RLS; adding columns/indexes does not affect it. Migration adds no new tenant table (no new `FORCE RLS` clause needed). Catalog/KB volumes are small → the generated-column backfill rewrite is cheap; note for future large tenants.

**`packages/core/src/products/service.ts` (`listProducts` search branch):**
- WHERE adds OR arms: `search_latin @@ to_tsquery('simple', <orPrefix(chaty_romanize(q))>)` and fuzzy `word_similarity(chaty_romanize(name), chaty_romanize(q)) > 0.3`. Keep the existing same-script `search`/`word_similarity(name,q)` arms (belt-and-suspenders).
- ORDER: blended `coalesce(ts_rank(search_latin, …),0) + word_similarity(chaty_romanize(name), chaty_romanize(q))` folded into the existing blended rank.
- `orPrefixTsquery` already Unicode-preserving; it will run on the romanized (Latin) string. Query-side romanization is done in SQL (`chaty_romanize($q)`), never in TS — one source of truth.

**`packages/core/src/knowledge/search.ts`:** add a third RRF arm — a **lexical** arm on `chunks.search_latin` with `plainto_tsquery('simple', chaty_romanize(q))` — fused with the existing vector arm (original `q` embedding) and lexical arm (original `q`). Confidence gate (§7.2 stage 3) unchanged; the new arm only adds recall.

### 4.2 Component B — AI-driven, catalog-aware querying
- **`packages/agent/src/tools/index.ts`** `search_knowledge.execute`: `const q = (query?.trim() || ctx.searchQuery || "").trim();` — the model's own query wins; the pre-call rewrite is a fallback, not an override. `search_products` already uses the model query. Forced retrieval on step 0 (`run.ts:445`) is retained → grounding guarantee intact.
- **Catalog context in the prompt.** Extend `computeToolDesc` (core) and/or the tenant block (`prompt/render.ts`) so the system prompt carries the store's **category list with counts**. The model can then map browse intent → `list_categories`, and pick sane `category`/`query` values.

### 4.3 Component C — catalog browse
- **New core service** `listCategories(tenantId): {category, productCount, priceFrom}[]` (distinct active categories with a priceable-variant EXISTS guard, mirroring `search_products`' filter; returns only categories that actually have sellable products).
- **New agent tool** `list_categories` (no args) in `makeTools` → returns the above as plain JSON. Description: "List what this store sells, by category, when the customer asks generally or you need to orient." No HTTP route → no `tests/isolation` `COVERED_ENDPOINTS` change.

### 4.4 Component D — routing + groundedness
- **History-aware classification.** `classifyAndRewrite` (`run.ts:364`) receives the last ~4 turns (from `input.history`) in the classify model call; `CLASSIFY_SYSTEM` updated to use context ("classify the LATEST message given the conversation; a bare number/'yes'/'ok' continuing an order is NOT smalltalk"). Deterministic mock/heuristic path unchanged (already `!/\d/` for digits).
- **Groundedness backstop.** Tighten the smalltalk classification to *pure* greetings/thanks, and extend `smalltalkTripped` (`guards/checks.ts`) to also reroute a "smalltalk" draft that asserts availability/catalog facts (not only digit/currency) → the guarded factual path regenerates it grounded. Exact assertion signal finalized in the plan (candidate: any product/category term from the tenant catalog appearing in a smalltalk draft, or a possessive/"we have"-class pattern across the store's language).
- **Order nudge.** One prompt line (tenant block or constitution addendum): order intent → resolve options + qty → `preview_order` → read the summary back → on explicit "yes" `create_order`. (Constitution edits bump `CONSTITUTION_VERSION` and bust the shared cache prefix — keep the change minimal.)

## 5. Interfaces (new/changed)

| Unit | Kind | Signature / change | Depends on |
|---|---|---|---|
| `chaty_romanize` | SQL fn | `text → text`, IMMUTABLE | — |
| `products.search_latin`, `chunks.search_latin` | generated columns | tsvector via `chaty_romanize` | `chaty_romanize` |
| `listProducts` | core (changed) | adds romanized lexical+fuzzy arms | new columns |
| `searchKnowledge` | core (changed) | +1 romanized lexical RRF arm | `chunks.search_latin` |
| `listCategories` | core (new) | `(tenantId) → {category, productCount, priceFrom}[]` | products |
| `list_categories` | agent tool (new) | no args → categories JSON | `listCategories` |
| `search_knowledge` | agent tool (changed) | model query preferred over `ctx.searchQuery` | — |
| `classifyAndRewrite` | agent (changed) | history-aware classify | `input.history` |
| `smalltalkTripped` | agent guard (changed) | also reroute availability assertions | — |

## 6. Testing
- **Unit (core):** `chaty_romanize` table (Georgian↔Latin, multi-char letters, idempotency, digits/Latin passthrough); `listProducts` returns the product for `"dildo"`, `"დილდო"`, `"dild"` (typo), and category-only; `listCategories` (priceable-only, counts); `searchKnowledge` romanized-arm recall.
- **Unit (agent):** classify routes `"9"` after "how many?" to factual; `search_knowledge` uses the model query; `list_categories` tool shape; `smalltalkTripped` reroutes an availability assertion.
- **Evals (CI gates):** add transliteration retrieval cases (`evals/retrieval`) and order-completion + browse + ungrounded-smalltalk trap cases (`evals/traps`). Seed throwaway tenants into `chaty_test`.
- **Regression:** `products/search.test.ts`, `knowledge/search.test.ts`, agent suite, isolation. All local runs use the mandated `chaty_test` + fake/mock env prefix.
- **Typecheck:** `pnpm --filter @chaty/db|@chaty/core|@chaty/agent typecheck` green before done.

## 7. Build order
1. **DB:** `chaty_romanize` + `search_latin` generated columns + indexes (migration; `db:generate`/`db:migrate` against `chaty_test` first, then prod after review).
2. **Core:** `listProducts` search arms; `listCategories`; `searchKnowledge` romanized arm; tests.
3. **Agent:** `search_knowledge` query; `list_categories` tool; catalog context in prompt/tool-desc; history-aware classify; smalltalk backstop; order nudge; tests.
4. **Evals** + full regression + typechecks.

## 8. Risks / open questions
- **Romanization ambiguity** (Latin→Georgian is many-to-one: "ch" = ჩ or ჭ; "t" = თ/ტ; "k" = კ/ქ). We only romanize **Georgian→Latin** (deterministic) on both index and query, collapsing to a common Latin space, so ambiguity does not block matching; near-collisions are absorbed by the trigram fuzzy arm. Acceptable; revisit if precision complaints arise.
- **Generated-column backfill** rewrites `products`/`chunks` once — trivial at current scale; flag before a large-tenant rollout.
- **Smalltalk-assertion detection** (D backstop) is the least crisp piece — finalize the exact signal in the plan; worst case it defaults to "route non-greetings to factual," which is safe (grounded) if slightly costlier.
- **Constitution edit** for the order nudge busts the platform-wide prompt cache once (§17.2) — keep it to one line, or place the nudge in the tenant block to avoid the global cache bust.

## 9. Explicitly deferred (not this spec)
- **E** — `/start` (and `/start <payload>`) command interception; make `handoff` non-terminal so an opaque message can't brick the bot.
- **F** — persist `reply_traces` + `cost_usd` on channel dispatch (Telegram/WhatsApp/Meta), so channel replies are debuggable.
- **G** — per-tenant primary/default language setting; apply `welcome_message` on `/start`; optionally mirror the customer's script.

### Deferred/tracked during implementation (2026-07-24, decided at the final whole-branch review)
- **D groundedness backstop (§4.4) — DEFERRED, not shipped.** The `smalltalkTripped` extension (reroute a "smalltalk" draft that asserts availability/catalog facts, e.g. the #3542 "we have dildos" leak) was NOT implemented this branch. The tightened `CLASSIFY_SYSTEM` (Task 7) is the primary defense; §8 rated the residual low with a safe worst case (non-greetings route to the guarded factual path). Revisit if a real ungrounded-availability leak is observed. (`guards/checks.ts` `smalltalkTripped` still trips only on digit/currency/commitment.)
- **Romanized product-search prefix-OR precision — TRACKED for §17.1.** `chaty_search_tsquery` is OR-of-unstemmed-prefix, so a short query token prefix-matches longer product words (`"pro"`→`"product"`) across all products in `listProducts`. Bounded (recall tool + §16.4 output guards catch fabrication), but imprecise. The KNOWLEDGE-gate manifestation was fixed (commit `89737b3`: the `fts_latin` arm is scoped to non-ASCII/cross-script chunks — for ASCII content the plain AND-exact arm is authoritative). The product side stays as-is for now; candidate mitigations for the §17.1 calibration pass: drop sub-3-char tokens in `chaty_search_tsquery`, occurrence-aware scoring, or scope the product romanized arm to non-ASCII names too.
- **Migration `0019` snapshot — follow-up.** No `meta/0019_snapshot.json` was written (harmless: `migrate.ts` reads `_journal.json` + `.sql` only). A future non-`--custom` `drizzle-kit generate` would drift vs the stale `0018` snapshot; backfill the snapshot or document the hand-written-migration exemption in the drizzle meta README before anyone runs `generate`.
