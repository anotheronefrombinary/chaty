# Build audit — weeks 1-3 (skeptical, code-vs-spec) + forward-plan gaps

*2026-07-10. Read-only audit: 5 auditors read the actual source (not the integrator reports), then 24 verification passes re-checked every non-trivial claim against the code. Weeks 4-5 (widget/billing) excluded — in flight at audit time.*

## Verdict
**The shipped code delivers the spec's guarantees. Zero CRITICAL, zero HIGH gaps survived verification** — 19 findings: **4 MEDIUM + 15 LOW**, most LOW being correctly-deferred forward/hardening work. The existential concern — tenant isolation — was rated provably airtight.

### What's provably SOLID (evidence-cited)
- **Isolation (wk1):** RLS `ENABLE`+`FORCE` on all 11 tenant tables (migrations 0000/0001), a CI guard reading `pg_policies` that fails if any `tenant_id` table lacks it; `withTenant` is the only tenant DB path (parameterized `set_config`, safe over raw SQL); fail-closed proven per-table (`rls.test.ts`); admin IDOR closed by `(tenant,id)` + RLS, driven end-to-end in `http.test.ts` (B→A = 404, A unharmed); mass-assignment blocked by strict whitelist with 9 probes; invariants (≥1 variant, price_min/max, currency, normalization) enforced at parse/write time, not by comment.
- **SSRF (wk2):** `assertPublicUrl` on every hop incl. `redirect:'manual'` re-validation; blocklist covers metadata/loopback/private/CGNAT/IPv6/IPv4-mapped; resolves all A/AAAA and rejects if any is private; prod bypass hard-refused.
- **Retrieval/agent (wk2-3):** confidence gate reads absolute sim/ts_rank (not the RRF sum); content-hash skip avoids re-embeds; credit reservation is atomic (`UPDATE…WHERE balance>0 RETURNING` before the call) with refund on error+abort and `consumeStream`; factual turns buffer before the §16.4 guards; forced retrieval on factual turns; tools tenant-scoped via `withTenant`; §14.1 middleware order correct; conversation IDOR closed.

---

## MEDIUM gaps (worth fixing — 2 are in shipped code, 2 are forward)

**M1 — `search_products` filters applied in JS over a 20-row relevance window (SHIPPED, wk2/§4).**
`packages/agent/src/tools/index.ts:191-197` builds the list arg with only `{active,pageSize:20,search,inStockOnly}` — **category / attribute filters / maxPrice are never pushed into SQL**, so they filter the top-20-by-relevance in JS. A real match ranked 21+ is dropped. "leather bags under $50" can silently return nothing. → Push `category` (ilike), `filters` (`@>`), `maxPrice` into the WHERE so LIMIT is over the *filtered* set. Fix in the post-4/5 cleanup.

**M2 — Price guard has a union-only fallback = the laundering hole §16.4 warns about (SHIPPED, wk3/§16.4).**
`packages/agent/src/guards/checks.ts:99-110` only binds an amount to its row *inside* `if (near!==null)`; `nearestLabel` searches product/zone names within an 80-char window and returns null otherwise → then the check falls back to "amount appears somewhere in the union." An amount with no nearby name isn't bound to the right row. → When no label is near, fail closed for multi-row unions (require the amount to belong to a row whose label appears in the draft). Fix in cleanup.

**M3 — Retrieval + trap evals not in CI (SHIPPED tooling, wk2/§7.4).**
`evals/` has no `package.json`, so `pnpm -r test` skips `run-retrieval.ts`/`run-traps.ts` — hit-rate & groundedness regressions aren't caught on change. → Make `evals/` a workspace package or add a dedicated CI job. Cheap; do in cleanup.

**M4 — Order confirmation-token single-use has no state store (FORWARD, §11.3).**
Spec says the token is "single-use, consumed server-side," but it's a stateless HMAC — can't self-invalidate before expiry; a looping model could replay it into duplicate orders. → Add a consumed-nonces table (insert-first) in the **phase-2 orders migration**. Not yet built, so not a live bug — but must land with orders.

---

## LOW gaps — grouped (mostly correctly-deferred; several are week-6 "before public traffic")

**Reliability / ops (fold into week-6 deploy hardening, before wider traffic):**
- **No backups/PITR** — single local `pgdata` volume, no WAL archiving; the billing ledger + all PII are un-backed-up. *Highest-priority LOW.*
- **No LLM observability** — Langfuse absent from compose; only the in-request `debug` payload exists.
- **LiteLLM fallback routing absent** — one provider (openai), no `fallbacks`; a provider outage downs every tenant.
- **Rate-limit counters in-process** (`InMemoryRateLimiter`) not the spec's durable unlogged-Postgres table — caps reset on restart, don't hold across processes. Blocks multi-process scale-out.
- **No platform-wide kill switch** — only per-tenant `agent_paused`.
- **Health check shallow/mis-pathed; synthetic canary probe absent.**
- **No load/soak/concurrency testing** anywhere; the "~10 req/s → move to Redis" claim has no measurement ritual.
- **"Deploy hardening" (wk6) is undefined**; no staging env / online-migration (expand-contract) discipline for schema changes against the live billing DB.

**Groundedness depth:**
- **§16.5 verifier deferred AND optional** → non-price policy claims (return windows, warranty) are structurally unguarded in the live product. Recommend: default-on for high-stakes intents before public signup.
- **Money extractor blind to bare integers** (`"…is 199."` — no symbol, no cents) → an ungrounded round price escapes.
- **Smalltalk tripwire narrower than the guard battery** — an unbacked commitment in a "smalltalk"-classified turn streams unguarded.

**Forward-plan / platform:**
- **Signup anti-abuse unspecified** — week-6 public signup + credit-free playground on the internal key = unbounded platform-cost vector; need email-verified signup + per-IP/ASN limits + a global playground budget cap.
- **Takeover SSE `Last-Event-ID` resume is broken by construction** — spec says "id-ordered" but `messages.id` is a random UUID. Needs a monotonic seq column in the phase-2 inbox migration.
- **Owner console (§15.4) never scheduled**, and platform-admin identity/authz is unmodeled — yet impersonation + dead-letter queue are prerequisites for operating live billing.
- **24h Meta window** dismissed as "irrelevant" but it breaks slow human-takeover/handoff replies on Meta channels.
- **No DB scaling/read-replica plan**; LISTEN/NOTIFY + `SET LOCAL` constrain the pooling options scaling needs.

**Also (unverified LOW):** `tenants` root table stores `litellm_key` with no RLS backstop; `widget-settings` route wasn't in the isolation matrix (being added in wk4/5); IPv4-*compatible* (not -mapped) IPv6 form not blocked.

---

## Deferred-but-tracked (auditors confirmed these are intentional, not misses)
Zero-active-variant flagging job; CSV cross-import atomicity (unique index catches it); the §16.5 verifier; email/Telegram notifiers (LoggingNotifier is the live default); the durable rate_counters table (seam exists).

## Action mapping
- **Post-4/5 cleanup pass (code):** M1, M2, M3, money-extractor + tripwire tightening.
- **Week-6 deploy hardening (elevated to must-have-before-wider-traffic):** backups/PITR, Langfuse, LiteLLM fallbacks, durable rate limiter, platform kill switch, real health+canary, signup anti-abuse, staging+online-migration discipline, a load/soak test.
- **Phase-2 migrations:** confirmation-nonce table (M4), monotonic messages seq (SSE resume).
- **Schedule:** minimal owner console (§15.4) + platform-admin identity into wk5-6.
- **Default-on §16.5 verifier** for high-stakes intents before public signup.
