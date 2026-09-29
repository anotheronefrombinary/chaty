# chaty — project status & resume guide

**As of 2026-09-29.** Everything below was verified against the working tree and
the live box on that date, not recalled from notes. Where a claim is a test
result it names the numbers; where something is unverified it says so.

This is the "pick it back up" document. It answers: what stage is this, what
works, what doesn't, and what do I do first after a clone. It deliberately does
not duplicate:

- [`docs/SPEC.md`](SPEC.md) — the frozen v1.1 spec. Still the contract.
- [`CLAUDE.md`](../CLAUDE.md) — build conventions and the iron rules.
- [`docs/ops/deploy-hardening.md`](ops/deploy-hardening.md) — the per-item ops
  hardening table (DONE / STAGED / TODO). Authoritative for ops; §7 here only
  lifts the items that still block.

---

## 1. Where it stands

**Phases 1–4 of the SPEC roadmap (§11.6) are implemented and deployed.** The
product is feature-complete against the frozen spec: the agent, widget, catalog,
credits, inbox/takeover, orders, channels, catalog sync, and billing all exist in
code and ship in the running build. chaty.ge is live and serving.

It is **pre-launch, not post-launch**: 6 tenants and 90 messages in prod, 0
orders. That is seed and smoke-test data, not customers.

**Development has been dormant since 2026-07-28** — two months. The 2026-09
commits are backup/infrastructure work, not product work.

| Phase | SPEC §11.6 scope | State |
|---|---|---|
| 1 | Agent, widget, catalog, credits | Shipped, live |
| 2 | Inbox + takeover + tags + AI analysis · orders + `preview_order`/`create_order` · platform Telegram bot + Sheets | Shipped |
| 3 | Channels (Telegram / WhatsApp / Messenger / IG) · catalog sync (Woo / Shopify / CS-Cart) | Shipped; **WhatsApp + Messenger/IG are code-complete but dormant pending Meta App Review** (§6) |
| 4 | Subscription plans, entitlements, billing portal | Shipped (Stripe Checkout gated on `STRIPE_SECRET_KEY`) |

Scale: ~95k lines of non-test TypeScript across 648 files, 21 migrations, 91 API
routes, 195 test files.

| Workspace | Src files | Non-test lines | Test files |
|---|---|---|---|
| `apps/web` | 407 | 49,961 | 59 |
| `packages/core` | 158 | 29,848 | 78 |
| `packages/agent` | 24 | 5,209 | 13 |
| `packages/db` | 8 | 3,100 | 3 |
| `apps/worker` | 31 | 2,806 | 12 |
| `apps/widget` | 15 | 2,434 | 7 |
| `tests/isolation` | 5 | 1,489 | 23 |

---

## 2. What is live right now

Verified on the box 2026-09-29:

| Thing | State |
|---|---|
| `chaty-web`, `chaty-worker` | active |
| `chaty-backup.timer`, `chaty-canary.timer` | active |
| `chaty-postgres-1`, `chaty-litellm-1` | up 3 weeks, postgres healthy |
| `https://chaty.ge` | HTTP 200 |
| `POST /v1/chat` | HTTP 400 on an empty body — zod rejecting as designed |

Prod row counts (read-only, via `chaty_ops`): 6 tenants · 5 members · 7 products
· 7 documents · 13 chunks · 9 conversations · 90 messages · **0 orders** · 1
channel connection.

The agent runs on real `gpt-4o-mini` through LiteLLM with per-tenant virtual
keys. Live inference is real; traffic is not.

### 2.1 What is actually switched on

This is the gap that matters most and is invisible from the code: chaty is
feature-complete in the repo, but the prod `.env` leaves nearly every optional
subsystem unconfigured. Each one fails closed by design, so the app is healthy —
it is just running as an AI agent and nothing else.

| Env key | Prod | Consequence while unset |
|---|---|---|
| `OPENAI_API_KEY`, `LITELLM_MASTER_KEY` | **set** | the agent works — real gpt-4o-mini |
| `CREDENTIAL_MASTER_KEY` | **set** | channel/store credentials encrypt at rest |
| `CHANNEL_WEBHOOK_BASE_URL` | **set** | Telegram setWebhook has a public base |
| `STRIPE_SECRET_KEY` | unset | **no money can be taken** — billing routes 503 `billing_not_configured` |
| `TELEGRAM_BOT_TOKEN` | unset | platform order-notification bot dormant |
| `META_APP_SECRET`, `META_APP_ID` | unset | Messenger/IG dormant — `/webhooks/meta` GET 403, POST 503 |
| `WHATSAPP_CHANNEL_ENABLED` | unset | WhatsApp adapter not registered |
| `TURNSTILE_SECRET_KEY` | unset | **widget bot-protection off** — close before public traffic |
| `SENTRY_DSN` | unset | no error tracking |
| `UPLOADS_S3_BUCKET` | unset | customer image uploads dormant |
| `GOOGLE_SA_JSON` | unset | Sheets order sync dormant |
| `GOOGLE_TRANSLATE_API_KEY` | unset | v1.3 translations off |
| `RESTIC_REPOSITORY` | unset | no off-host backup |

So "Shipped" in §1 means *the code ships and is tested*, not *it is serving
traffic*. Turning any row on is configuration, not development — except Meta,
which additionally needs App Review (§6).

**Surfaces:** marketing (`/`, `/pricing`, `/faq`, `/legal/*`), auth, dashboard
(overview, products + categories/brands/promotions, knowledge, conversations,
orders, integrations, billing, playground, onboarding, settings), `/platform/admins`,
and webhooks for stripe, telegram (per-connection + platform), meta, whatsapp.

---

## 3. What works — verified test baseline

Run 2026-09-29 against `chaty_test` with `NODE_ENV=test` and fake/mock
providers. **2,328 tests pass; nothing fails.**

| Suite | Result |
|---|---|
| `packages/db` | 11 passed (3 files) |
| `packages/core` | 803 passed (78 files) |
| `packages/agent` | 190 passed (13 files) |
| `apps/worker` | 66 passed (12 files) |
| `apps/web` | 567 passed, 1 skipped (59 files) |
| `apps/widget` | 65 passed (7 files) |
| **Total (package suites)** | **1702 passing, 0 failing** |
| `pnpm typecheck` | clean — all 7 packages, 0 TS errors |
| `tests/isolation` (the gate) | 626 passed (23 files) — cross-tenant matrix + RLS, 13.5 min |


**The one gotcha that will cost you an hour.** The box `.env` is the **live prod
env**, and it sets `NODE_ENV=production`. If you source it when running tests,
four `packages/core/src/ingest/pipeline.test.ts` cases fail with
`URL refused: address 127.0.0.1 is not a public destination`. That is not a bug:
`ssrfGuardDisabled()` in `packages/core/src/ingest/fetchers.ts` hard-refuses the
`INGEST_ALLOW_PRIVATE_TARGETS=1` test bypass under production, deliberately, so a
stray flag in a prod `.env` cannot reopen SSRF. Export `NODE_ENV=test`. CI does
exactly this — it writes its own throwaway `.env` with `NODE_ENV=test`.

**Never point tests at the prod database.** Naive substitution is a trap:
`${DATABASE_URL/\/chaty/\/chaty_test}` matches the `//chaty` in
`postgres://chaty_app` and silently rewrites the *username*, leaving the database
as prod. Anchor on the suffix — `${DATABASE_URL%/chaty}/chaty_test` — and assert
the result ends in `/chaty_test` before running anything.

**CI gates** (`.github/workflows/ci.yml`): typecheck all packages → all tests
including the isolation gate → retrieval evals (§7.4) → hallucination trap suite
(§16.8) → dependency audit (fails on high+). The isolation suite self-enforces
coverage: every route under `apps/web/src/app/api/admin` must appear in
`COVERED_ENDPOINTS` in `tests/isolation/http.test.ts` or the suite fails.

---

## 4. Branch topology — read before you start

`main` is **33 commits behind** the real work. Everything lives on
`feat/meta-whatsapp-connect`, which is a strict superset: it contains all of
`main` and all of `feat/agent-search-understanding`, with nothing diverged.

| Branch | Commits | Contains |
|---|---|---|
| `main` | 106 | behind — do not branch from this |
| `feat/agent-search-understanding` | 107 | `main` + 1 |
| `feat/meta-whatsapp-connect` | 139 | everything — **the true tip** |

Those 33 commits are the Meta/WhatsApp SP1 connect work (Embedded Signup, token
refresh sweep, channel lifecycle), the whole marketing site, and the orders
Telegram-topic fix.

**First decision on resuming: merge `feat/meta-whatsapp-connect` into `main`.**
It is a fast-forward — no conflicts — and leaving it unmerged is the single
easiest way to lose track of two months of work.

---

## 5. Resuming from a clean clone

The repo is self-sufficient for *code*. It is not self-sufficient for *running*:
two things are deliberately not in Git.

**Not in the repo, by design:**

1. **`.env` — real secrets.** Git-ignored. `.env.example` lists every key with
   empty values. Without `CREDENTIAL_MASTER_KEY` specifically, every encrypted
   channel/store credential in a restored database is permanently undecryptable.
   `scripts/encrypt-secrets.sh` produces a committable gpg-AES256 bundle;
   `scripts/decrypt-secrets.sh --extract` restores it. **As of this writing the
   bundle has not been created — the secrets exist only on this box.**
2. **Database contents.** `backups/` holds 34 nightly `pg_dump` artifacts; they
   are git-ignored (billing ledger + tenant PII) and have **no off-host copy**.

```bash
git clone https://github.com/anotheronefrombinary/chaty.git /var/chaty
cd /var/chaty
git checkout feat/meta-whatsapp-connect        # NOT main — see §4

cp .env.example .env                           # then fill it, or:
./scripts/decrypt-secrets.sh --extract         # if the bundle exists

docker compose up -d postgres                  # NEVER add -v — see §7
pnpm install
pnpm db:migrate && pnpm db:seed
pnpm dev                                       # :3000
```

After any DB recreate, re-run
`pnpm --filter @chaty/core exec tsx scripts/golive.mts` to re-provision tenant
LiteLLM keys — the litellm database is separate, so keys go null on a wipe.

Running the suites (note the DB and `NODE_ENV`, per §3):

```bash
export DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test"
export DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test"
export NODE_ENV=test EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock \
       ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1
pnpm test && pnpm test:isolation
```

---

## 6. What is left

Nothing in the spec is unimplemented. What remains is **external dependencies,
polish, and ops** — no large build.

**Blocked on third parties (no code work available):**

- **Meta App Review.** WhatsApp, Messenger and Instagram are code-complete but
  dormant. `/webhooks/meta` is a clean no-op (GET 403, POST 503) until
  `META_APP_SECRET` is set; the WhatsApp server adapter stays hard-gated behind
  `WHATSAPP_CHANNEL_ENABLED`; with no adapter registered, inbound is
  acknowledged and discarded (`200 {ok, ignored:"adapter_not_registered"}`)
  regardless of tenant connect state. Needs Business Verification (independent
  multi-week clock) plus App Review with a working screencast. See
  `docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md` and
  `docs/ops/meta-review-checklist.md`.
  Note the 2026-01-15 Meta AI-chatbot policy in the `.env.example` comments.

**Code TODOs — only 4 in the entire tree, all the same stub:**

- `packages/core/src/notify/index.ts` — the email provider is a log line, not a
  send (§17.4). Blocks the §14.4 handoff email, the §5.5 low-balance/zero email,
  and phase-2 owner order notifications.

**Ops — see `docs/ops/deploy-hardening.md` for the full table. Still open:**

| Item | State |
|---|---|
| Off-host backup replication | **TODO** — dumps sit on the same box as the DB they restore. `scripts/backup-offsite.sh` + `chaty-backup-offsite.{service,timer}` exist in the repo but are **not installed** on the box; `RESTIC_*`/`AWS_*` are stubbed in `.env.example` for Cloudflare R2 |
| Durable rate limiter | web still uses `InMemoryRateLimiter`; the Postgres-backed `rate_counters` path is shipped and load-validated but not wired in. Swap before multi-process scale-out |
| LiteLLM fallback routing | `infra/litellm/config.yaml` has retries + timeout but no `fallbacks:` — one provider down takes everyone down |
| PITR / WAL archiving | staged (commented) in `docker-compose.yml`; enabling needs a scheduled Postgres restart |
| LLM observability (Langfuse) | deferred to a dedicated host; LiteLLM spend logs + §14.2 debug payload cover it meanwhile |

**Deliberately deferred (decided, not forgotten):**

- **§4.4 groundedness backstop "D"** — the `smalltalkTripped` extension that
  would reroute a smalltalk draft asserting catalog facts. Not shipped; the
  tightened `CLASSIFY_SYSTEM` is the primary defense and the residual was rated
  low. Revisit only if a real ungrounded-availability leak is observed.
  (`docs/superpowers/specs/2026-07-15-agent-search-understanding-design.md` §123)
- **Retrieval reranking** (SPEC §7) — measure first.
- **Product vector search** — the deterministic backbone was chosen first;
  knowledge keeps its vector arm.
- **Stock write-back / decrement on order** — documented v1 overselling window.

**Also on disk, unstarted:** `ConcurrentsDashboard/COMPETITOR-ANALYSIS-Widgera.md`
(23 annotated competitor screenshots) and
`docs/audits/2026-07-29-i18n-localization-audit.md` — the last things gathered
before the pause, with no code written against them.

---

## 7. Landmines

Hard-won; each of these has already cost real damage or a long debug.

- **`docker compose ... down -v` destroys the prod `chaty_pgdata` volume.** This
  has happened once. Staging is `infra/compose.staging.yml` with its own project
  name — use the standalone `docker compose -f infra/compose.staging.yml
  --profile staging ...`, never the base compose file on the `-f` list.
- **The box `.env` is the LIVE PROD env.** Point package tests at `chaty_test`
  (§3) and export `NODE_ENV=test`.
- **`rm -rf apps/web/.next` 500s the running prod `next start`.** Clear only
  `apps/web/.next/dev` (a corrupt Turbopack cache there deadlocks `/platform`
  dev-compile), never `.next`, while `chaty-web` runs.
- **`NEXT_PUBLIC_*` are inlined at `next build` time.** Changing any of them
  needs a rebuild, not a restart. This gates the Meta connect buttons.
- **`.gitignore` trailing comments are not comments.** `data/  # tenant uploads`
  matched nothing for months and let 7 upload fixtures into history. Fixed
  2026-09-29; keep pattern lines bare.

---

## 8. Suggested first session back

Housekeeping, in order — each is small and each protects what already exists:

1. **Fast-forward `main` to `feat/meta-whatsapp-connect`** (§4). Two months of
   work is currently reachable only from a feature branch.
2. **Create the encrypted secrets bundle and push it** (§5). The keys exist in
   exactly one place right now; `CREDENTIAL_MASTER_KEY` is not regenerable
   without orphaning every stored channel credential.
3. **Re-establish the baseline** — `pnpm typecheck`, `pnpm test`,
   `pnpm test:isolation` — before changing anything, so a later failure is
   provably yours and not two months of drift.

Then the real question is what "done" means, because **there is no meaningful
feature work left in the spec** — §6 is external dependencies and ops. The
shortest path to a launchable product is configuration, not code:

- **Stripe is the actual revenue blocker.** `STRIPE_SECRET_KEY` is unset, so
  billing routes 503 and no money can be taken (§2.1). Code is shipped and
  tested; this is keys plus a webhook endpoint.
- **Turnstile before any public traffic.** `TURNSTILE_SECRET_KEY` is unset, so
  widget bot-protection is off — the one genuinely unsafe gap for a public launch.
- **Sentry** is a five-minute setup that stops the next incident being invisible.
- **Meta App Review** runs on someone else's clock — start it early because it
  blocks nothing else and unblocks three channels.
- **Off-host backups** (§6) — the dumps still share a host with the database.

A reasonable framing: the build phase is over; what is left is a *launch* phase.
