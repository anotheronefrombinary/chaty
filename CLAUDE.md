# chaty — build conventions

Multi-tenant AI customer-support/sales SaaS. **The spec is `docs/SPEC.md` (v1.1, frozen) — read the section you're implementing before writing code.** The prior product died of 85 tenant-isolation vulnerabilities; isolation rules here are non-negotiable.

## Stack (versions verified against registries on 2026-07-09 — do not downgrade)

| Thing | Version | Notes |
|---|---|---|
| Node | 24 LTS (host: 24.18) | |
| pnpm | 11.10.0 | workspace monorepo |
| TypeScript | 5.9.3 (pinned down from 7.0.2) | TS7's native compiler cannot be loaded by `next build`'s type-check worker (crashes; Next then auto-installs a stray `typescript` into apps/web). Pinned 2026-07-09 by the integrator; with 5.9.3 the in-build check runs normally. Re-try TS7 when Next supports the native compiler API. |
| Next.js | 16.2.10 (App Router) | apps/web |
| React | 19.2.7 | |
| Tailwind | 4.3.2 (via @tailwindcss/postcss) | CSS-first config, no tailwind.config.js |
| Drizzle ORM / Kit | 0.45.2 / 0.31.10 | packages/db |
| Postgres | 18 + pgvector 0.8.3 (`pgvector/pgvector:0.8.3-pg18`) | docker compose, localhost:5432 |
| better-auth | 1.6.23 | drizzle adapter; peers verified for next16/drizzle0.45 |
| pg-boss | 12.25.1 | apps/worker |
| zod | 4.4.3 | v4 API — not v3 idioms |
| Vercel AI SDK | 7.0.19 (`ai`) + @ai-sdk/openai-compatible 3.0.7 + @ai-sdk/provider 4.0.3 | packages/agent |
| vitest | 4.1.10 | |
| Stripe SDK | 22.3.1 | week 5; not yet installed |
| LiteLLM | v1.91.1 | week 3; infra/litellm/ |

**APIs moved fast in all of these. Verify current API shapes with the context7 docs tool before writing non-trivial code against Next 16, Drizzle 0.45 (RLS/pgPolicy), better-auth 1.6, zod 4, pg-boss 12, Tailwind 4.**

## Workspace layout

- `packages/db` — Drizzle schema (SPEC §3 verbatim incl. v1.1 amendments), RLS policies, migrations, `withTenant`, seed. Owns everything SQL.
- `packages/core` — domain services: `createProduct`/`updateProduct` (default-variant invariant, price_min/max recompute), CSV import, tenant provisioning, ingestion (§7.1), retrieval `searchKnowledge` (§7.2), embeddings client, business facts. Pure TS, no HTTP.
- `packages/agent` — the AI agent (SPEC §4 + §16): model provider (litellm + deterministic `mock`, mirrors the fake-embeddings belt — `MODEL_PROVIDER`, `ALLOW_MOCK_MODEL`), the tool suite, system-prompt/constitution rendering, §16.4 deterministic output guards, the streamText run loop. Consumed by the /v1/chat handler and the playground. NOW LIVE on real gpt-4o-mini via LiteLLM (per-tenant virtual keys provisioned).
- `apps/widget` — SPEC §8: the embeddable widget. Vite + Preact, NO Next stack (keep the bundle tiny). Two outputs: a vanilla-TS `embed.js` loader (<30KB, injects a floating button + iframe) and the Preact chat app served inside the iframe (streams SSE from same-origin /v1/chat). Built to `apps/widget/dist`, served by nginx.
- Stripe (`stripe` 22.3.1) is in apps/web for billing (SPEC §5/§11.5). Real Checkout is gated on `STRIPE_SECRET_KEY` — the ledger/usage/degradation work without it, same pattern as the OpenAI key.
- `apps/web` — Next 16 App Router: admin UI + API routes. Routes are thin: validate (zod) → call core service inside `withTenant` → respond.
- `apps/worker` — pg-boss queues (ingest, sync, webhook, analysis, rollup).
- `tests/isolation` — the cross-tenant 403/404 matrix + RLS tests. **This suite is the week-1 definition of done.**

**Test env note:** the box `.env` is live-litellm (`MODEL_PROVIDER=litellm`, `EMBEDDINGS_PROVIDER=litellm`). Run local test suites with `EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1` prefixed — a few core/agent tests are provider-sensitive by design. CI already uses fake/mock. Green baselines (2026-07-11, post-phase-3): core 509, agent 125, worker 24, web 208, widget 65, isolation 401; eval rails run-retrieval + run-traps are CI gates. The `evals/` scripts seed throwaway tenants into `DATABASE_URL` — point them at `chaty_test` locally, not the dev DB.

**⚠️ DANGER — never run `docker compose ... down -v`** with the base `docker-compose.yml` on the `-f` list: it destroys the prod `chaty_pgdata` volume (this happened once). Staging is `infra/compose.staging.yml` with its own project `name: chaty-staging` (isolated volumes) — use the standalone form `docker compose -f infra/compose.staging.yml --profile staging ...`. Backups: `scripts/backup.sh` (nightly systemd timer) → `backups/`; restore drill `scripts/restore-drill.sh`. Off-host replication still TODO. After any DB recreate, re-run `pnpm --filter @chaty/core exec tsx scripts/golive.mts` to re-provision tenant LiteLLM keys (litellm DB is separate; keys go null on wipe).
- `infra/` — compose init SQL, nginx vhost, litellm config.

## Iron rules (SPEC §3 — every agent, every file)

1. **Every tenant-owned table**: `tenant_id` column + RLS policy (`ENABLE` + `FORCE ROW LEVEL SECURITY`, `USING (tenant_id = current_setting('app.tenant_id')::uuid)`).
2. **`withTenant(tenantId, fn)` is the only sanctioned query path** — a transaction wrapper doing `SET LOCAL app.tenant_id`. Every tool execute, every service call, every job step opens its own. No bare `db.` calls in request/service code.
3. **Three DB roles**: `chaty_app` (RLS-bound — the ONLY role request code uses; `DATABASE_URL`), `chaty_admin` (migrations only), `chaty_ops` (BYPASSRLS — cross-tenant jobs only, never handlers).
4. Keep hand-written `tenant_id = $x` predicates as belt-and-suspenders where natural.
5. All external input validated with zod at the boundary. Server recomputes anything money-related; never trust client or model arithmetic.
6. Secrets only via env (`/var/chaty/.env`, git-ignored). Never log credentials or PII.

## Working agreements for agents

- **Do not run `pnpm add/install/dlx` or edit any package.json** — deps are pre-declared; if you genuinely need a new package, STOP and report it in your final message instead.
- Do not touch files outside your assigned directories (root configs are frozen).
- `pnpm --filter <pkg> typecheck` must pass for your package before you report done.
- Postgres is live at `127.0.0.1:5432` (see `.env`); migrations run with `DATABASE_URL_ADMIN`.
- Commit nothing — the orchestrator commits.
- Money is `numeric(12,2)` strings end-to-end; never float arithmetic on prices.

## Commands

```bash
docker compose up -d postgres     # from /var/chaty (needs .env)
pnpm install
pnpm db:generate && pnpm db:migrate && pnpm db:seed
pnpm dev                          # web on :3000
pnpm test:isolation               # the gate
```
