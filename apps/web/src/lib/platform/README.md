# Platform owner console (`/platform`) — ops notes

SPEC §15.4 / §14.5 / §14.7. This is the **one god-mode surface**. Access is
gated by membership in the `platform_admins` table (see `guard.ts`); a
non-admin (or logged-out) request to any `/platform` page or `/api/platform/*`
route gets a plain **404** so the console's existence is never revealed.

## Bootstrapping the first platform admin (chicken-and-egg)

There is deliberately **no UI** to grant the first admin — the console that
would host it is gated by this very table. Bootstrap the founder once with a
direct SQL insert (run as `chaty_admin` or `chaty_app`):

```sql
-- Make an existing signed-up user a platform admin.
INSERT INTO platform_admins (user_id)
SELECT id FROM "user" WHERE lower(email) = lower('owner@example.com')
ON CONFLICT (user_id) DO NOTHING;
```

One-liner against the dev DB:

```bash
docker compose exec -T postgres psql -U chaty_admin -d chaty -c \
  "insert into platform_admins (user_id) select id from \"user\" where lower(email)=lower('owner@example.com') on conflict do nothing;"
```

The user must have signed up first (a row in `"user"`). After bootstrap, the
founder can grant/revoke other admins from the console
(`POST`/`DELETE /api/platform/admins`, backed by `admins.ts`).

## Roles used here (and why)

- **Metrics / anomaly feed** are genuinely cross-tenant aggregates →
  `dangerouslyCrossTenantDb()` (the sanctioned platform-analytics path).
- **Single-tenant reads** (detail, impersonation-gated inspection) →
  `withTenant(tenantId)` like all tenant data.
- **Dead-letter queue** lives in the pg-boss `pgboss` schema owned by
  `chaty_admin` → read/re-enqueued via `getAdminDb()`. Documented exception:
  queue plumbing is platform infra, not tenant data, and the console is the
  god-mode ops surface.

## Impersonation (audited, never silent — §14.5)

Clicking **Impersonate** writes an `admin_impersonations` row (which admin,
which tenant, when, why) and sets a signed, httpOnly, tenant-bound cookie. A
persistent banner shows while it is open; the deep (PII) tenant views refuse to
render unless an active impersonation bound to that exact tenant exists.
**Stop** stamps `ended_at`; the cookie alone grants nothing once the row is
closed (`getActiveImpersonation` re-checks the DB every time).
