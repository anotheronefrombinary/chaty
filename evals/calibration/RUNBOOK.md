# Retrieval calibration runbook (SPEC §17.1)

Closes the go-live TODO: **with real `text-embedding-3-small` embeddings the §7.2
stage-3 confidence gate over-passes semantically-adjacent-but-unanswerable queries**
("do you accept crypto?" sitting right next to the Payments doc). This runbook is the
exact procedure to (1) sweep the gate thresholds against a labelled set, (2) pick an
operating point with **≥95% precision on "answered"** without collapsing recall, (3)
prove that the residual leaks are the **§16.5 verifier's** job, not the threshold's,
and (4) know when to re-run all of it.

It is a **procedure + data contracts only**. It writes no code that imports the app.
Two small, clearly-scoped extensions to the existing `evals/run-retrieval.ts` are
*requested* here (see "Harness wiring") for whoever owns that file; this document and
the three data files (`calibration-set.json`, `recall-set.json`, `fixture-kb.md`) are
everything they need to implement them.

---

## 0. What this measures, and what it does not

Two independent questions, two data files, two metrics. Do not conflate them.

| Question | File | Metric | Failure mode it catches |
|---|---|---|---|
| When we choose to answer, are we right to? | `calibration-set.json` | **precision on "answered"** (+ a recall floor on answerable) | hallucinating an answer the KB doesn't contain (gate leaks) |
| When an answer exists, do we even retrieve it? | `recall-set.json` | **recall@5** | silently returning nothing / wrong doc for a real question |

Recall@5 is upstream of the gate: if the right doc isn't in the top 5, no threshold
can save you. **Run recall first.** If recall@5 is below target, fix retrieval
(chunking, embedder choice, query rewrite) before touching the gate — calibrating a
gate on top of broken recall just tunes the rate at which you refuse answerable
questions.

---

## 1. Prerequisites

1. **Real embeddings frozen.** The whole exercise is meaningless under
   `EMBEDDINGS_PROVIDER=fake` (deterministic hash noise: the vec arm only matches
   byte-identical text — see `evals/retrieval/README.md`). You need the LiteLLM
   provider live and the embedding model chosen and pinned (`text-embedding-3-small`
   / 1536 dims per §7.1, or whatever the §17.1 embedding benchmark froze). Thresholds
   are **model-specific and non-portable** — a set calibrated on 3-small is invalid
   for 3-large or bge-m3.
2. **A canary tenant.** A dedicated dev/staging tenant seeded from `fixture-kb.md`.
   The existing harness already does idempotent wipe-and-reseed per `tenantSlug`
   inside `withTenant` on the RLS-bound app role — reuse that. Suggested slug:
   `eval-calibration-elva`. Never point calibration at a real tenant.
3. **Gate params overridable at run time.** The three knobs must be settable without
   editing `packages/core/src/knowledge/config.ts` between runs (see "Harness
   wiring"): `KNOWLEDGE_MAX_DISTANCE` (the `$max_dist` cosine-distance floor in the
   vec CTE, §7.2 stage 2), `SIM_THRESHOLD` (gate on `max(vec.sim)`, stage 3),
   `FTS_THRESHOLD` (gate on `max(ts_rank)`, stage 3).

---

## 2. Seed the canary KB

Transcribe `fixture-kb.md` into the corpus shape the harness already consumes (one
bullet = one chunk; use the exact document titles from the topic map):

```jsonc
// calibration corpus (same shape as evals/retrieval/cases.acme.json "corpus")
{ "tenantSlug": "eval-calibration-elva",
  "corpus": [
    { "title": "Shipping & Delivery", "url": "https://elva.ge/shipping", "chunks": ["…","…","…"] },
    { "title": "Payment Methods",     "url": "https://elva.ge/payments", "chunks": ["…","…","…"] }
    /* … all 8 documents from fixture-kb.md … */
  ] }
```

The corpus is authored **once** and frozen with the labels. If you edit KB content,
you must re-audit every `answerable` / `found:false` label — the "Deliberately silent
on" lines in `fixture-kb.md` are what make the adjacency labels correct.

## 3. Convert the labelled set to the harness case shape

`calibration-set.json` uses the §17.1 label schema (`{id, query, answerable,
expectedDocTopic, class, adjacentDocTopic, lang, note}`). The harness eats
`{id, query, expect}`. Map it — `expectedDocTopic → docTopics[topic] → documentTitle`
for answerable cases, `{found:false}` for everything unanswerable — with `jq`, no app
import:

```bash
jq '
  .docTopics as $t
  | [ .cases[] | {
      id,
      query,
      class,            # carried through so the harness can bucket precision by class
      lang,
      expect: (if .answerable then {documentTitle: $t[.expectedDocTopic]}
               else {found: false} end)
    } ]
' calibration-set.json > /tmp/calibration.cases.json
```

`recall-set.json` maps the same way (`pairs[]`, all answerable), and is run with
**k=5** rather than the harness's default hit@8.

---

## 4. Metrics — precise definitions

Let a case be **answered** iff `searchKnowledge` returns `found:true` (the gate
passed). Over `calibration-set.json`:

- **TP** = answerable cases that were answered.
- **FP** = unanswerable cases that were answered (the gate leaked). Split FP by class:
  `FP_adj` (adjacent) and `FP_off` (off-topic) — this split is the whole diagnosis.
- **FN** = answerable cases that were refused (`found:false`) — a false "not sure".

```
precision_answered = TP / (TP + FP)          # SPEC target ≥ 0.95
recall_answerable  = TP / (TP + FN)           # over-refusal guard — see below
```

**You must pin a recall floor, or the target is gameable.** 95% precision is trivially
achieved by refusing everything (0 answered → 0 FP → precision undefined/vacuous, and
in practice a gate tuned only for precision drifts toward refusing borderline
answerable queries). A false "not sure" is cheaper than a hallucination (§7.2) — but
not free: it's a customer who got no answer and a handoff that didn't need to happen.
**Operating rule: maximise `recall_answerable` subject to `precision_answered ≥ 0.95`,
with a hard floor `recall_answerable ≥ 0.90`.** Report both numbers for every
candidate operating point; never report precision alone.

### The precision headroom is tiny — that's the point

With the current set (**34 answerable, 21 unanswerable**), if you retain all 34
answerable, the number of unanswerable leaks you can tolerate at 95% precision is:

```
34 / (34 + k) ≥ 0.95   ⇒   k ≤ 1.78   ⇒   k ≤ 1
```

**At most one** unanswerable case may pass the gate. Generally, allowed-leaks =
`floor(answerable_retained / 19)`. There are **13 adjacency cases** — the ones most
likely to leak — so precision is, in practice, *entirely* determined by how many
adjacency cases you stop. This is why the adjacency class is decisive and why (§7)
it forces the verifier.

---

## 5. The sweep

Run the gate over the calibration set at every point of a 3-D grid and record
precision, recall, and the **per-class FP split**. Seed grid (these are starting
brackets for `text-embedding-3-small`'s compressed similarity band — see §7 — **not**
trusted values; the sweep's job is to find the real ones):

| knob | env | seed grid | reads |
|---|---|---|---|
| distance floor | `KNOWLEDGE_MAX_DISTANCE` | 0.35, 0.40, 0.45, 0.50, 0.55, 0.60 | `embedding <=> $qvec` (cosine distance) |
| similarity gate | `SIM_THRESHOLD` | 0.30, 0.35, 0.40, 0.45, 0.50 | `max(vec.sim)` = `1 − distance` |
| fts gate | `FTS_THRESHOLD` | 0.01, 0.03, 0.05, 0.08, 0.12 | `max(ts_rank)` |

```bash
# no app import — just re-invokes the existing harness with the sweep extension on.
for D in 0.35 0.40 0.45 0.50 0.55 0.60; do
 for S in 0.30 0.35 0.40 0.45 0.50; do
  for F in 0.01 0.03 0.05 0.08 0.12; do
    KNOWLEDGE_MAX_DISTANCE=$D SIM_THRESHOLD=$S FTS_THRESHOLD=$F \
    CALIBRATION_MODE=1 \
    pnpm --filter @chaty/core exec tsx ../../evals/run-retrieval.ts /tmp/calibration.cases.json
  done
 done
done | tee sweep.tsv
```

**Do not tune blind against the aggregate.** Before choosing anything, dump the raw
signals per case and look at the distributions:

```
# one row per case — the diagnostic artifact
id    class    lang    maxSim    maxTsRank    found    correctDoc
```

Plot (or just sort) `maxSim` and `maxTsRank` for the three buckets — `answerable`,
`adjacent_unanswerable`, `offtopic_unanswerable`. The expected picture (confirm it on
real embeddings; it is the empirical basis for §7):

- **off-topic** — low `maxSim`, no/low `maxTsRank`. Sits well below the answerable
  cloud → **separable by a scalar.** The distance floor + `SIM_THRESHOLD` gate these
  cleanly and cheaply.
- **answerable** — high `maxSim`, mixed `maxTsRank` (cross-lingual/paraphrase cases
  carry little FTS, so they lean on sim).
- **adjacent** — high `maxSim` *and* often high `maxTsRank`, **overlapping the
  answerable cloud.** No horizontal line separates adjacent from answerable.

## 6. Pick the operating point

From `sweep.tsv`, take the grid point that **maximises `recall_answerable` subject to
`precision_answered ≥ 0.95` and `recall_answerable ≥ 0.90`.** Tie-break toward higher
recall, then toward the lower (looser) `SIM_THRESHOLD` (better multilingual recall
headroom). Record the winning triple and its full confusion breakdown in a decision
record (§9) and update `packages/core/src/knowledge/config.ts` (config author's task
— this runbook does not touch it) with the values, replacing the pre-calibration
defaults.

**If no grid point clears 0.95 precision without dropping recall below 0.90** — which,
per §7, is the *expected* outcome once the adjacency class is present — then the gate
alone cannot hit the target and you proceed to the verifier (§7). Set thresholds to
the best precision/recall trade-off that keeps recall ≥ 0.90 (this cleanly handles
off-topic and protects answerable recall), and hand the residual adjacency leaks to
§16.5. **Do not** chase the last few points of precision by cranking `SIM_THRESHOLD`
up into the answerable cloud — that trades hallucinations for false refusals on real
customer questions, which the recall floor is there to forbid.

---

## 7. Verifier vs threshold tuning — when each is the right tool

**Spoiler, and the core finding of this exercise: the semantic-adjacency class needs
the §16.5 verifier, not threshold tuning. Thresholds cannot separate it, by
construction.**

### Why a scalar threshold cannot separate adjacency

The stage-3 gate reads **cosine similarity and `ts_rank`** — both measure *topical
proximity*, "is this chunk about the same thing as the query?" They do **not** measure
*answerability*, "does this chunk actually contain the answer?" For an adjacency case
those two questions diverge:

- `cal-adj-crypto-en` ("do you accept crypto?") embeds tight to the Payments doc
  because the model encodes the **topic** ("payment methods") far more strongly than
  the one **proposition** that is missing ("…including crypto"). `text-embedding-3-small`
  packs vectors into a narrow cone (OpenAI embeddings are known to sit in a compressed,
  high-baseline similarity band — near-neighbours differ by tenths, not by the full
  0–1 range), so this query's `maxSim` lands in the **same band** as
  `cal-pay-cards-en` ("which cards do you accept?"), which **is** answerable. The FTS
  arm fires too, on "accept"/"pay". Both absolute signals say "confident payments
  hit."
- The only difference between the answerable and the unanswerable payment question is
  a single content word whose **absence** cannot be represented as a lower similarity —
  a vector encodes what text *is about*, not the proposition it *fails to assert*.
- `cal-adj-sameday-en` makes this undeniable: the literal string "same day" **is in
  the shipping chunk** (about dispatch), so `ts_rank` is high and `maxSim` is high — yet
  the delivery question is unanswered. Every keyword/threshold gate leaks it.

Therefore any `SIM_THRESHOLD`/`FTS_THRESHOLD` high enough to reject the crypto/Japan/
same-day cases is also high enough to reject the cards/Batumi/dispatch cases sitting
in the same band — you buy precision by destroying recall on genuine questions. The
classes **overlap in the gate's entire input space**; a threshold is a horizontal
line through a cloud where the two colours are interleaved. It cannot work, and the
sweep in §5–6 is the *evidence* that it cannot (the adjacency FP count will not go to
≤1 without recall falling through the floor).

### Why the verifier can

The §16.5 verifier asks a **different question at a different level**: *"Given ONLY
this evidence, is every claim in the draft supported? Answer per claim."* That is a
proposition-level entailment check, not a geometry measurement. It can say: "the
evidence lists Visa, Mastercard, Apple Pay, Google Pay, instalments, and cash on
delivery; it does **not** state whether crypto is accepted → **unsupported** →
fall back to not-sure + human." It reads the same retrieved chunks the gate passed,
but evaluates *answerability* rather than *proximity* — exactly the axis the scalar is
blind to. Unsupported → the §16.6 honest fallback (and a logged knowledge gap → the
FAQ-draft flywheel).

### The decision rule

> **Tune the threshold for classes that are separable in signal space; route classes
> that overlap in signal space to the verifier.**

- **Threshold / distance-floor is the right tool** for **off-topic** unanswerables
  (weather, "do you sell cars", president-of-Georgia): they land far in embedding
  space with no FTS overlap — a clean scalar cut, zero extra latency or cost. This is
  the *first* line and it should catch the bulk of true negatives. Set the floor and
  `SIM_THRESHOLD` to gate off-topic while leaving the answerable cloud (and its
  multilingual/paraphrase tail) intact.
- **The verifier is the right tool** for the **adjacent** class: high sim *and* high
  rank, overlapping answerable, discriminated only by a missing proposition. It's a
  model call, so trigger it **selectively** per §16.5 — on claim-bearing / high-stakes
  intents (payment-acceptance, shipping-destination, discount/policy existence,
  warranty terms) — so it touches ~5–10% of replies, not all of them.
- **Operational test you can read straight off the sweep:** if raising `SIM_THRESHOLD`
  enough to gate a bad case *also* gates a good case in the calibration set (they're
  interleaved in the sim/rank scatter of §5), that class belongs to the verifier. If
  the bad cases sit clearly below every good case, the threshold owns them. The
  calibration set is *designed* so that the answerable/adjacency twins
  (cards↔crypto, Batumi↔Japan, warranty↔extended-warranty, instalments↔student-
  discount) fall on top of each other and the off-topic set falls away — so the sweep
  makes this split visible rather than theoretical.

### Measure the verifier's payoff

After enabling §16.5 on the adjacency intents, re-run the calibration set **with the
verifier in the loop** and recompute `precision_answered`. Expected: `FP_adj` drops to
~0 while `recall_answerable` is unchanged (the verifier only revisits cases the gate
*passed*, so it can raise precision without touching the refuse rate) → the ≥0.95
target is now reachable. If the verifier also flips genuine answerable cases to
not-sure (over-refusal), that shows up as `recall_answerable` dropping — tune the
verifier prompt / trigger, not the gate thresholds. Ship the verifier behind its
per-tenant flag (§16.5) and enable it when this measured payoff justifies the per-call
cost.

---

## 8. Re-calibration triggers

Thresholds are a **fingerprint of one embedding model + one chunking scheme + one FTS
config over one corpus**. Any of these invalidates the calibration — re-seed the
canary, re-sweep §5–6, and (if adjacency is in play) re-measure the verifier §7:

- **Embedding model or provider change** — 3-small → 3-large, → bge-m3, a provider/
  endpoint swap, or a silent model version bump. Different cone, different band; the
  old `SIM_THRESHOLD` is meaningless. (This is *the* sticky one — §7.1/§17.1.)
- **Chunking change** — target token size, overlap %, heading-aware splitter, the
  breadcrumb-prefix format, or FAQ one-chunk-per-QA rule. Changes what each vector
  encodes and thus every `maxSim`.
- **Distance metric or vector index change** — cosine → L2, HNSW params, iterative-
  scan mode. Changes the `sim` scale the gate compares against.
- **FTS change** — the `'simple'` tsvector config, a dictionary/stemmer, or the query
  builder (`plainto_tsquery` → an OR/prefix form). Changes the `ts_rank` scale, so
  `FTS_THRESHOLD` must move.
- **RRF / fusion change** — the `k=60` constant or the fusion formula. The gate reads
  absolute signals, not the RRF sum (§7.2), so this should *not* move the thresholds —
  but re-run to confirm the invariant held.
- **New language / market** — a design partner whose customers write in a language not
  represented here (the compressed band and cross-lingual sim differ by language). Add
  cases in that language and re-check both metrics.
- **Material corpus growth / new tenant profile** — larger corpora raise nearest-
  neighbour `maxSim` baselines (RAG grows "confidently wrong" as memory grows), so a
  gate calibrated on the small fixture may over-pass on a 500-doc tenant. Re-check on
  a canary sized like real tenants before trusting the numbers at scale.
- **Verifier prompt or model change** — re-measure §7's precision payoff.
- **Ritual cadence** — this is also a standing item in the §17.3 weekly failure
  review: every real gate miss / guard regeneration that review surfaces becomes a new
  calibration case, and a monthly canary re-run guards against silent provider drift.

---

## 9. Harness wiring (requested extensions — for the `run-retrieval.ts` owner)

This runbook and the three data files are input; the existing harness needs two small,
additive changes to consume them. Both live in `evals/**` (this scope owns the data;
the harness file's owner implements the code):

1. **Make the three gate params run-time overridable** so the §5 sweep can iterate
   without editing `config.ts`: read `KNOWLEDGE_MAX_DISTANCE` / `SIM_THRESHOLD` /
   `FTS_THRESHOLD` from env in `packages/core/src/knowledge/config.ts`, defaulting to
   the committed values. (Config author's call — noted here as the dependency the
   sweep has.)
2. **Add a `CALIBRATION_MODE` reporting path** that, over a converted calibration case
   file, emits per grid point: `precision_answered`, `recall_answerable`, and the FP
   split `FP_adj` / `FP_off` (bucketed by the `class` field carried through the §3
   `jq`), plus the per-case `id, class, lang, maxSim, maxTsRank, found` TSV of §5. The
   harness already surfaces `sim`/`trank` on returned chunks (`CaseOutcome.detail`) —
   this is aggregation, not new retrieval. Add a **k=5** recall mode for
   `recall-set.json` (the default is hit@8; §17.1 specifies recall@5).

Nothing here requires new app code paths — it reuses `searchKnowledge`, `seedCorpus`,
and the existing `sim`/`trank` projection.

## 10. Artifacts to keep per calibration run

Commit these under `evals/calibration/runs/<date>-<embedding-model>/` so a future
re-calibration can diff against them:

- `sweep.tsv` — the full grid with precision/recall/FP-split per point.
- `signals.tsv` — the per-case `maxSim`/`maxTsRank` scatter (the evidence for the
  verifier decision).
- `decision.md` — chosen `(KNOWLEDGE_MAX_DISTANCE, SIM_THRESHOLD, FTS_THRESHOLD)`, the
  resulting precision/recall, recall@5, whether the verifier was required, and the
  embedding model + chunking config hash the numbers are valid for.

---

## Flags — what still needs a human / real data

- **Synthetic set, not design-partner data.** Every query here is authored, not
  observed. Per §17.3 ("their first 50 conversations outteach any further planning"),
  the 2–3 design partners' **real** first questions must replace/augment this set
  before the numbers are load-bearing — especially the adjacency class: real customers
  will invent near-neighbour questions the fixture KB's silences don't anticipate, and
  those are exactly the ones that leak. Treat this set as the *scaffold* that proves
  the method and rails against regression; treat design-partner questions as the
  *calibration of record*.
- **Cannot be run today.** `EMBEDDINGS_PROVIDER=fake` on this box → the thresholds are
  un-pickable until LiteLLM + `text-embedding-3-small` are live and frozen. The seed
  grids in §5 are educated brackets, not answers.
- **Georgian / transliterated text needs a native check.** Authored by the model; the
  founder (Georgian) or a native speaker should sanity-check naturalness. There is no
  standard Georgian→Latin transliteration — real customer spelling varies (mitana vs
  mitxovna, girs vs ghirs, x vs kh); consider widening the transliteration variants
  from observed data once partners are live.
- **Recall floor is a business decision.** §17.1 fixes precision at ≥95% but is silent
  on the acceptable false-"not sure" rate. This runbook assumes `recall_answerable ≥
  0.90` (≤10% of answerable questions wrongly refused). Confirm that trade-off with
  whoever owns support quality — it directly sets how many real customers get an
  unnecessary handoff.
- **Verifier enablement at go-live.** §16.5 is phase-2 and behind a per-tenant flag.
  If the sweep confirms the gate alone can't hit 95% precision on the adjacency class
  (expected), then either the verifier ships earlier than phase 2 for the affected
  intents, or go-live knowingly accepts some adjacency hallucinations until it does.
  That is a real risk decision, not an eval detail — escalate it.
- **Fixture store assumptions.** "Elva" (apparel + electronics, Georgia-only shipping,
  30-day returns, TBC/BoG instalments, COD under 300 GEL, 12-month warranty) is an
  assumed profile. Real partner KBs differ; the *method* transfers, the specific labels
  do not.
- **business_facts overlap.** Hours/contact/payments/delivery are also served by the
  §16.1 `business_facts` tools, not only by RAG. This harness deliberately calibrates
  the RAG gate in isolation; someone should confirm the production routing (facts-tool
  vs search_knowledge) so a topic calibrated here isn't actually answered by the other
  path in prod.
```
