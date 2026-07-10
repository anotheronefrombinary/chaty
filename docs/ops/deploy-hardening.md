# Deploy hardening — week 6

Closes the audit gap *"'Deploy hardening' (wk6) is undefined; no staging env /
online-migration discipline for schema changes against the live billing DB."*
Scope of this doc: SPEC §13 (hardening checklist) + §14.5 (reliability) status,
the online-migration discipline, the staging environment, and the go/no-go gate
before the first external tenant.

Status key: **DONE** (shipped + verified) · **STAGED** (built, needs a gated
action to activate) · **TODO** (not yet built) · owner in parens.

---

## 1. §14.5 Reliability checklist

| Item | Status | Evidence / next action |
|---|---|---|
| Nightly Postgres logical backups | **DONE** (ops) | `scripts/backup.sh` + `infra/systemd/chaty-backup.{service,timer}`; install the timer (see backup-restore.md) |
| Tested restore | **DONE + RUN** (ops) | `scripts/restore-drill.sh` — chaty 0.6 s / litellm 4.3 s, row counts Δ=0 |
| Prod restore automation | **DONE** (ops) | `scripts/restore-prod.sh` (FORCE-guarded) |
| PITR / WAL archiving | **STAGED** (ops→integrator) | commented block in `docker-compose.yml`; enabling needs a **scheduled Postgres restart** |
| Off-host / off-site replication | **TODO** (founder) | needs a target host / object-store + creds — see backup-restore.md "Off-host" |
| LLM observability (Langfuse) | **DEFERRED → structured logging now** (ops) | v3 is a 6-container stack; deferred to a dedicated host. LiteLLM Postgres spend logs + §14.2 debug payload cover it meanwhile. See observability.md |
| LiteLLM fallback routing | **TODO** (health) | `infra/litellm/config.yaml` has `num_retries: 2` + `request_timeout: 30` but **no `fallbacks:`** — one provider still downs everyone. Add a second provider + `fallbacks` |
| Durable rate limiter | **STAGED** (db=done, web=todo) | `rate_counters` UNLOGGED table + `incrementRateCounter` shipped (migration 0005); **load-validated below**. Web still uses `InMemoryRateLimiter` (`apps/web/src/lib/chat/rate-limit.ts`) — swap the default `rateLimiter` for the Postgres-backed one before multi-process scale-out |
| Load / soak / concurrency test | **DONE + RUN** (ops) | `scripts/loadtest.mts` — numbers in §2 |
| Webhook signature + idempotency (Stripe) | **DONE** (web/core) | `webhook_events` insert-first, `apps/web/src/app/webhooks/stripe/`; Meta/Woo/Shopify land with their channels (phase 2) |
| Per-class pg-boss queues + dead-letter | **DONE** (worker) | ingest/sync/webhook/analysis/rollup queues exist |
| Platform-wide kill switch | **DONE** (db/web) | `platform_flags('platform_paused')` seeded + read in `apps/web/src/lib/chat/platform.ts` |
| Per-tenant kill switch (`agent_paused`) | **DONE** (schema) | column present; widget degrades to contact form |
| `admin_impersonations` (audited) | **DONE schema / TODO UI** (db/web) | table + RLS shipped (migration 0005); banner + owner console button owned by web |
| `/healthz` liveness | **PARTIAL** (web) | `apps/web/src/app/api/health/route.ts` is a **shallow liveness** probe (no DB). TODO: a deep readiness check (DB + litellm reachable) + an external uptime monitor on the real `/v1/chat` path |
| Synthetic canary probe (5-min scripted chat) | **DONE + WIRED** (health=script, ops=timer) | `scripts/canary.mts` (health agent) drives the real agent core against a canary tenant in playground mode; `infra/systemd/chaty-canary.{service,timer}` schedule it every 5 min — set `CANARY_PUBLIC_KEY`, then `systemctl enable --now chaty-canary.timer` |

---

## 2. Load/soak result — the durable rate limiter (measured, not assumed)

`scripts/loadtest.mts --mode=limiter` drives the **exact** production
`rate_counters` upsert (`INSERT … ON CONFLICT DO UPDATE`) under sustained
concurrency against the compose Postgres. Run 2026-07-10:

| Scenario | Concurrency | Throughput | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|---|
| Spread (4 counters) | 16 conns | **4,899 upserts/s** | 2.5 ms | 7.9 ms | 13.8 ms | 0 |
| **Hot row (1 counter — worst case)** | 32 conns | **5,650 upserts/s** | 4.3 ms | 14.2 ms | 22.5 ms | 0 |

**Verdict:** the §14.1 "~10 req/s → move to Redis" assumption is validated with
~**500× headroom**. Even with all 32 connections serialising on a single counter
row, throughput holds at thousands/s with sub-25 ms p99 and zero errors. Row-lock
waits appear (inherent to a shared counter) but do not degrade throughput. **The
UNLOGGED-Postgres limiter is adequate; no Redis needed at v1 scale.** Re-run after
the web path swaps to `incrementRateCounter`, and if real traffic ever shows the
counter as a hot spot in `pg_stat_activity`.

---

## 3. §13 hardening checklist (abuse / data / analytics)

| §13 item | Status | Note |
|---|---|---|
| Widget keys domain-locked (Origin check) | **DONE** (web) | §14.1 middleware |
| Turnstile-gated, IP/ASN-rate-limited anon-token mint | **DONE** (web) | signed anonToken, mint caps |
| Prompt-injection posture (data-wrapped chunks/tools) | **DONE** (agent) | `<knowledge>` blocks; red-team evals |
| IP-level rate limits in front of the app | **PARTIAL** | app-level caps done; nginx/Cloudflare edge limits — configure at the edge (TODO ops/infra when CF is wired) |
| Admin test playground + sources panel | **DONE** (web) | §14.2 |
| Handoff / new-order alerts (Telegram) | phase 2 | notifier seam exists (LoggingNotifier default) |
| LiteLLM fallback routing | **TODO** (health) | see §1 |
| LLM observability | **DEFERRED** (ops) | see observability.md |
| Automated backups + tested restore | **DONE** (ops) | see §1 |
| Sentry for errors + uptime checks on /v1/chat | **TODO** | wire Sentry DSN + an external uptime monitor on the real chat path (not just shallow /healthz) |
| "Login as tenant" impersonation (audited) | **DONE schema / TODO UI** | see §1 |
| Encrypt `credentials` columns (AES-256-GCM/KMS) | **TODO** (§14.6) | phase 2, before channel creds land |
| PII retention / export / hard-delete | **partial** (§14.6) | retention job + GDPR delete path designed; verify before scale |
| Signup anti-abuse (email-verify + per-IP/ASN + playground budget cap) | **TODO** (web) | audit-flagged: unbounded platform-cost vector on the internal key — must land before public signup |

---

## 4. Online migration discipline — expand → backfill → contract

The billing ledger is live; a migration that locks or drops under load loses money
or breaks auth. **Only the migrations agent generates migrations**, but every
schema change against a live DB follows expand→contract so it is safe to deploy
while the old code is still running (rolling deploy, no big-bang downtime):

1. **EXPAND (backward-compatible add).** Add the new column/table/index as
   *nullable / with a default that doesn't rewrite the table / `CREATE INDEX
   CONCURRENTLY`*. Never `NOT NULL` without a default, never drop/rename in this
   step. Old and new code both work against this schema.
   - Postgres gotchas: adding a `NOT NULL DEFAULT <volatile>` rewrites the whole
     table (long lock) — split into add-nullable → backfill → set-not-null via a
     validated `CHECK`. Build indexes with `CONCURRENTLY` (outside a txn).
2. **DEPLOY code that writes both** old and new shape (dual-write) and can read
   either. Deploy to staging first (§5), run the migration there, run the suites +
   loadtest, then prod.
3. **BACKFILL** existing rows in **batches** (bounded by PK ranges, throttled) so
   autovacuum and replication keep up — never one giant `UPDATE`.
4. **FLIP** reads to the new shape once backfill is complete and verified.
5. **CONTRACT (a later, separate migration).** Drop the old column / constraint /
   rename **after** all running code no longer references it. Renames are done as
   add-new + backfill + drop-old, never an in-place `RENAME` under traffic.

Rules: forward-only migrations (a rollback is a new forward migration); every
migration rehearsed on staging with a **prod-shaped dump** (`restore-drill.sh`
proves the dump restores) before prod; migrations run as `chaty_admin`
(`DATABASE_URL_ADMIN`) only; take a `backup.sh` snapshot immediately before any
prod migration. Two current examples that MUST use this path: the phase-2
confirmation-nonce table (audit M4) and the monotonic `messages.seq` already added
in migration 0005.

---

## 5. Staging environment

**Ideal:** a second cheap host running the full compose (web + worker + litellm +
managed/containerised Postgres) — a true mirror. **Pragmatic on-box stand-in
(shipped):** `infra/compose.staging.yml`, an isolated Postgres on `127.0.0.1:5433`
with its own volume, brought up under the `staging` profile. Verified 2026-07-10
to boot healthy with the full three-role model, independent of prod.

Use it to rehearse every migration (the EXPAND + BACKFILL steps against a
prod-shaped dump), run the suites with `MODEL_PROVIDER=mock EMBEDDINGS_PROVIDER=fake`,
and run `loadtest.mts` — all before touching prod. Recipe + **safe teardown** are
in the header of `infra/compose.staging.yml`.

> ⚠️ **Operational footgun (learned the hard way in this build):** never run
> `docker compose … down -v` with the base `docker-compose.yml` on the `-f` list.
> `down` acts on the whole project and `-v` removes the **prod** `pgdata` volume.
> Tear staging down by service name: `docker compose … --profile staging rm -sf
> postgres-staging && docker volume rm chaty_pgdata_staging`. This exact mistake
> destroyed the dev/prod `pgdata` volume during week-6 hardening — recovery is
> `FORCE=1 scripts/restore-prod.sh` from the nightly dump, which is precisely why
> the backup deliverable exists and is tested. Backups are not theoretical.

---

## 6. Pre-first-external-tenant gate (go / no-go)

Before onboarding the first non-founder tenant, ALL must be green:

- [ ] Nightly backup timer installed and **one restore drill passed this week**.
- [ ] **Off-host replication live** (backups + WAL leave this host) — the current
      single-host posture does NOT survive host loss. *(TODO — founder creds.)*
- [ ] WAL archiving enabled (PITR), or the ≤24 h RPO explicitly accepted in writing.
- [ ] Durable rate limiter wired into the web path (not `InMemoryRateLimiter`) if
      running >1 web process; else single-process posture documented.
- [ ] LiteLLM `fallbacks` configured (a provider outage degrades, not downs).
- [ ] Signup anti-abuse: email-verified signup + per-IP/ASN mint caps + a global
      playground budget cap on the internal key.
- [ ] Deep `/healthz` (DB + litellm) + external uptime monitor on the real
      `/v1/chat` path + a 5-min synthetic canary chat.
- [ ] Sentry (or equivalent) capturing errors from web + worker.
- [ ] `credentials` column encryption in place before any channel/store creds are
      stored.
- [ ] Staging rehearsal is part of the deploy runbook; migrations follow §4.
- [ ] Platform + per-tenant kill switches verified reachable from the owner console.

Owner-console impersonation + dead-letter queue (§15.4) should land alongside, since
they are prerequisites for operating live billing.
