# chaty

Multi-tenant AI customer service & sales agent for e-commerce SMBs. Businesses add their catalog and knowledge, embed a chat widget, and buy prepaid credits (1 credit = 1 AI reply). RAG-grounded: the agent never states a price, stock level, or policy that didn't come from a tool.

- **Status & resume guide:** [`docs/PROJECT-STATUS.md`](docs/PROJECT-STATUS.md) — what stage this is, what works, what's left, and what to do first after a clone. **Start here.**
- **Spec:** [`docs/SPEC.md`](docs/SPEC.md) (v1.1 — frozen)
- **Conventions:** [`CLAUDE.md`](CLAUDE.md)
- **Domain:** chaty.ge (Cloudflare-proxied → this host)

## Quick start

```bash
cp .env.example .env   # fill secrets: openssl rand -hex 32
docker compose up -d postgres
pnpm install
pnpm db:migrate && pnpm db:seed
pnpm dev
```

## Security model

Postgres row-level security with `FORCE ROW LEVEL SECURITY` on every tenant table, keyed to a per-transaction `app.tenant_id` GUC set by `withTenant()`. The app connects as an RLS-bound role; a forgotten filter fails closed. `tests/isolation` asserts tenant A can never read tenant B — that suite gates every merge.
