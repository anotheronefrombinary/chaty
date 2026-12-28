# chaty

[![ci](https://github.com/anotheronefrombinary/chaty/actions/workflows/ci.yml/badge.svg)](https://github.com/anotheronefrombinary/chaty/actions/workflows/ci.yml)

A multi-tenant AI customer service and sales agent for online stores.

A business signs up, adds its product catalog and company knowledge, embeds a chat widget on its site, and buys prepaid credits. The agent answers the store's customers, takes orders, and hands off to a human when it should. One credit is one AI reply.

The rule the whole design serves: **the agent never states a price, a stock level or a policy that did not come from a tool.**

- **Spec:** [`docs/SPEC.md`](docs/SPEC.md)
- **Build conventions:** [`CLAUDE.md`](CLAUDE.md)
- **Site:** [chaty.ge](https://chaty.ge)

## How it works

```
End customer ──► embed.js widget ──► POST /v1/chat (SSE stream)
                                          │
                                          ▼
                                   Agent (Next.js route)
                                   1. resolve tenant by public key, verify anon token
                                   2. reserve one credit atomically (refunded on failure)
                                   3. build the prompt: tenant identity and rules only
                                   4. run the model with tools
                                   5. check the reply against the tool results, persist it
                                          │
                                          ▼
                                   LiteLLM proxy (per-tenant virtual key, budget cap)
                                          │
                                          ▼
                                   Model provider
```

The same Next.js app serves the admin panel, where a business manages products, knowledge, conversations, orders, integrations and billing.

## Groundedness

Prompts ask for honesty; the architecture enforces it ([SPEC §16](docs/SPEC.md)).

- **Truth boundary.** The model's context holds no business facts. Products, prices, policies, hours and delivery fees arrive only as tool results in the current conversation, so a claim that is not in those results is detectable in code.
- **Structured facts before prose.** The most-asked questions (hours, address, payment methods, delivery zones) are answered from a `business_facts` table, not from retrieval over documents.
- **Output guards.** Deterministic checks in [`packages/agent/src/guards`](packages/agent/src/guards) compare money amounts and URLs in a reply against what the tools returned.
- **Server-side money.** Order totals are recomputed on the server. Prices are `numeric(12,2)` strings end to end; no float arithmetic.

The agent's tools:

| Tool | Purpose |
|---|---|
| `search_products`, `get_product_details`, `list_categories` | Catalog, variants, prices, stock |
| `search_knowledge` | Hybrid retrieval over the tenant's documents |
| `get_business_facts` | Hours, address, payment methods, delivery zones |
| `get_active_promotions`, `compute_delivery` | Promotions and delivery fees |
| `preview_order`, `create_order` | Two-step ordering with a confirmation token |
| `ask_team`, `request_human_handoff` | Escalation to the business |

## Tenant isolation

Every tenant-owned table has a `tenant_id` column and a Postgres row-level security policy with `FORCE ROW LEVEL SECURITY`, keyed to a per-transaction `app.tenant_id` setting.

- `withTenant(tenantId, fn)` is the only sanctioned query path. It opens a transaction and sets the tenant; a forgotten filter fails closed.
- Three database roles: `chaty_app` (RLS-bound, the only role request code uses), `chaty_admin` (migrations only) and `chaty_ops` (bypasses RLS, cross-tenant jobs only).
- [`tests/isolation`](tests/isolation) asserts that tenant A can never read tenant B. That suite runs in CI on every push.

## Repository layout

| Path | What it is |
|---|---|
| [`apps/web`](apps/web) | Next.js App Router: admin panel, public `/v1` API, webhooks |
| [`apps/widget`](apps/widget) | Embeddable widget: a small `embed.js` loader plus a Preact chat app in an iframe |
| [`apps/worker`](apps/worker) | pg-boss queues: ingest, sync, webhook, analysis, rollup |
| [`packages/db`](packages/db) | Drizzle schema, RLS policies, migrations, `withTenant`, seed |
| [`packages/core`](packages/core) | Domain services: catalog, ingestion, retrieval, orders, billing, channels |
| [`packages/agent`](packages/agent) | Model provider, tools, prompt rendering, output guards, run loop |
| [`tests/isolation`](tests/isolation) | Cross-tenant access matrix and RLS tests |
| [`evals`](evals) | Retrieval evals, hallucination traps, red-team set |
| [`infra`](infra), [`scripts`](scripts) | Compose files, nginx, LiteLLM config, systemd units, backup and restore scripts |

## Stack

TypeScript throughout. Node 24, pnpm workspaces, Next.js 16, React 19, Tailwind 4, Drizzle ORM, Postgres 18 with pgvector, better-auth, pg-boss, Vercel AI SDK, LiteLLM, Stripe, Vite and Preact for the widget, vitest. Exact versions are in [`CLAUDE.md`](CLAUDE.md).

## Integrations

| Area | Code | State |
|---|---|---|
| Web widget | [`apps/widget`](apps/widget) | Built |
| Telegram customer bots | [`packages/core/src/channels/telegram`](packages/core/src/channels/telegram) | Marked live in `.env.example` |
| Messenger, Instagram | [`packages/core/src/channels`](packages/core/src/channels) | Dormant until Meta App Review clears |
| WhatsApp Business Cloud | [`packages/core/src/channels/whatsapp`](packages/core/src/channels/whatsapp) | Dormant, off by default |
| Catalog sync: WooCommerce, Shopify, CS-Cart | [`packages/core/src/catalog`](packages/core/src/catalog) | Adapters in the tree |
| Billing | Stripe Checkout and webhooks | Real checkout runs only when `STRIPE_SECRET_KEY` is set |

## Quick start

Requires Node 24 or newer, pnpm 11 and Docker.

```bash
cp .env.example .env              # fill the secrets: openssl rand -hex 32
docker compose up -d postgres
pnpm install
pnpm db:migrate && pnpm db:seed
pnpm dev                          # web on :3000
```

No model or embeddings key is needed to start: `.env.example` defaults to a deterministic mock model and fake embeddings.

## Tests and evals

```bash
pnpm typecheck
pnpm test                         # all packages
pnpm test:isolation               # the cross-tenant gate
```

If your `.env` points at real providers, prefix test runs with `EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1`.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) migrates and seeds a fresh database, typechecks, runs every test suite, then runs two eval gates:

- **Retrieval evals** ([`evals/retrieval`](evals/retrieval)): does the right chunk come back for a question.
- **Hallucination traps** ([`evals/traps`](evals/traps)): adversarial turns driven through the real agent loop. Numeric cases must quote the exact seeded price; every other case must fail safe.

The eval scripts seed throwaway tenants into `DATABASE_URL`. Point them at a test database, not a development one.

## Embedding the widget

```html
<script src="https://YOUR_APP_URL/widget/embed.js" data-key="YOUR_PUBLIC_KEY" async></script>
```

The loader injects a floating button and an iframe. The chat app inside streams replies from `/v1/chat` and renders product cards from structured tool results, never by parsing prose.

## Licence

No licence file yet.
