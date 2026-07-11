# Final full-stack audit — is the plan finished?

*2026-07-11. 9 dimensional auditors read the real code against the full spec (§1–17 + the §10/§11.6 roadmap); every non-trivial finding adversarially re-verified. Read-only.*

## Verdict
**All 4 phases / 20 weeks are BUILT and the product runs end-to-end. It is NOT 100% every-spec-line finished.** Every dimension is "complete-with-dormant" or "has-gaps"; **0 critical, 0 high** gaps survived verification — **2 medium + ~18 low**, all either polish, §13/§14 hardening "requirements," or founder-decision items. Ground truth: every suite passes solo (core 527, agent 125, worker 29, web 250, widget 65, isolation 432, evals 26/26); 9 migrations applied.

Three honest buckets — only GAP means "unfinished work":
- **DONE** — 139 spec items provably built across the 9 dimensions.
- **DORMANT** — code-complete, waiting on a founder credential/decision (NOT gaps): Stripe/payment gateway, WhatsApp+Messenger+IG (Meta review + the WhatsApp policy), Telegram-notify bot token, Google Sheets SA, Turnstile, off-host R2 backup. Each no-ops/503s cleanly until credentialed.
- **DEFERRED** — intentionally punted with tracking + graceful degradation: §16.5 verifier (spec itself marks it phase-2/flagged), tenant_daily rollup (computed on the fly), order stock-decrement (§11.3 "known v1 gap"), email-verified signup, reconciliation leg-2, LiteLLM 2nd-provider fallback + Langfuse.

## Real GAPs (the actual punch-list)

### MEDIUM (worth fixing)
1. **Order completion is broken on the LIVE Telegram customer-bot channel** (§11.1+§11.3). The channel runner doesn't thread the two-phase `create_order` confirmation token across turns the way the widget handler does (`makeChannelAgentRunner` never loads `getPendingOrder`/passes `pendingOrder`), so `create_order` hits `not_confirmed` — a customer can *preview* an order over Telegram but "yes" won't place it. Order-taking works on the widget; it silently doesn't on Telegram. Fix: mirror the widget handler's pending-order threading in the channel dispatcher.
2. **Settings dashboard page is a stale "Arrives in week 6" placeholder** (§15.2). `settings/page.tsx` still renders `PlaceholderPage(week=6)` — profile / public-key display / danger zone aren't built, and it shows a literally-false "arrives in week 6" badge in production. Fix: build the real Settings page.

### LOW — hardening / compliance (§13/§14 "requirements")
- **PII retention + per-end-user export + hard-delete/erasure not built** — yet the LIVE privacy policy promises them. No `/api/admin/end-users/:id`, no retention sweep. Matters for GDPR before real EU customers. (§14.6)
- **Customer image uploads → vision model: not built** at all (widget composer is text-only; no R2 upload/EXIF/image-part). (§14.3)
- **Returning-customer memory half-built** — `end_users.memory_summary` column + sidebar display exist, but the idle-analysis job never writes it and it's never prepended to the prompt. (§14.3)
- **No Sentry / error tracking** on web or worker (structured logs only). (§14.5)
- **10%-remaining low-balance owner alert never fires** — only the zero-balance alert does (handler passes `kind:"zero"` only; `"threshold"` never emitted). (§5.5)
- **12-month FIFO credit-expiry job doesn't exist** (no `reason='expiry'` writer, no cron). (§5.7)
- **Reconciliation leg-2** (messages.cost_usd vs per-tenant LiteLLM spend) not built, though the console labels cost "reconciled." (§5.6/§14.7 — tracked as deferred)

### LOW — UI/polish
- Widget-appearance editor + live preview + re-accessible embed code missing from Agent settings (write path exists server-side; the editor UI doesn't). (§15.2)
- Widget image-upload affordance absent (pairs with the vision gap). (§15.3)
- No "handoff rules" config in Agent settings; spend-anomaly alert shown on the console but not pushed to the owner's Telegram; "model cost mix" not surfaced; §16.6 flywheel missing its auto-FAQ-draft half; a couple of calibration-runbook/env-name mismatches.

## Bottom line
Weeks 1–20 are structurally complete and the product does what it's for: a stranger signs up, connects a store + Telegram bot, and a grounded AI answers customers and (on the widget) takes orders — live, on real inference, with tenant isolation proven by 432 tests. What remains is a short punch-list of 2 real bugs + a hardening/compliance/polish backlog, plus the dormant items that light up with credentials. The "billing portal + tax" milestone is deferred by design (founder picks a non-Stripe merchant-of-record).
