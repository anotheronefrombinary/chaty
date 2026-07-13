# Multi-Workspace (one user, many tenants + switcher) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one account own/join multiple fully-isolated workspaces (tenants) and switch between them from the dashboard topbar — same UI, completely separate data, billing, agent, and keys per workspace.

**Architecture:** `tenant_members` is already many-to-many (`PK (tenant_id, user_id)`); v1's "one workspace per user" is a single unique index we drop. The active workspace is an HttpOnly cookie holding a tenant id that the server **always re-verifies against the user's own memberships under RLS** before honoring (forged/stale values fail closed to the first membership, ordered deterministically: createdAt then tenant id). All 72 admin route handlers on disk (the count the isolation suite's inventory guard tracks) resolve their tenant through the single `requireTenant()` choke point in `apps/web/src/lib/guard.ts` — except the deliberately session-only handlers (e.g. `admin/bootstrap`, which runs pre-tenant), which take no tenant at all — so no route changes are needed. The signup double-provision race (previously backstopped by the dropped unique index) is replaced by a per-user Postgres advisory lock + membership count inside the provisioning transaction (valid under READ COMMITTED, which is asserted fail-loud). The cookie is ambient across tabs: mutations carry an optional `X-Chaty-Workspace` assertion header that 409s on mismatch, and a switch broadcasts a cross-tab reload so stale tabs never silently write into the wrong (own) workspace.

**Tech Stack:** Next 16 App Router, better-auth 1.6 (untouched — no session schema changes), Drizzle 0.45 + Postgres 18 RLS, zod 4, React Query, vitest 4.

## Global Constraints

- Iron rules (CLAUDE.md / SPEC §3): every tenant-owned query runs inside `withTenant(tenantId, fn)`; request code uses only the RLS-bound `chaty_app` role; all external input validated with zod at the boundary.
- **Never run `docker compose ... down -v`** with the base compose file. The box `.env` points at the LIVE prod DB. **The core and web unit suites are ALSO DB-backed** — their vitest setups load `/var/chaty/.env` for `DATABASE_URL` (see `packages/core/vitest.setup.ts`, `apps/web/vitest.config.ts`), so running them bare writes throwaway rows into prod. NEVER run them without the `DATABASE_URL` override below. `pnpm test:isolation` is already safe (targets `chaty_test` via `DATABASE_URL_TEST` and refuses anything else).
- Do not run `pnpm add/install/dlx`; do not edit any `package.json`. No new dependencies are needed.
- Test env prefix for local package suites (this exact form — the `DATABASE_URL` swap-to-chaty_test is mandatory; shell env wins over the packages' `.env` loaders, which only fill unset vars):

  ```bash
  DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
  EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
  pnpm --filter @chaty/<pkg> test
  ```

  Every `Run:` command below for core/web tests uses this form. Run `pnpm test:isolation` at least once before the package suites in a task (its globalSetup applies pending migrations to `chaty_test`).
- `pnpm --filter <pkg> typecheck` must pass before a task is done.
- zod is v4 (`z.strictObject`, `z.uuid()`, `{ error: … }` messages) — not v3 idioms.
- `@chaty/core` must not import from `drizzle-orm` (deliberate; operators come from relational-query callbacks). Raw-SQL helpers live in `@chaty/db`.
- Do NOT run `pnpm dev` while the isolation http suite runs (Next dev lockfile).
- Green baselines to preserve: core 509, agent 125, worker 24, web 318, widget 65, isolation 401.
- Subagents commit per task on the current branch `main` (the orchestrator reviews between tasks); commit messages end with `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.
- **Deploy is NOT part of this plan.** Prod migration (`pnpm db:migrate`) + build + restart happen after review, by the user/orchestrator.

---

### Task 1: Drop the one-tenant-per-user unique index (schema + migration)

**Files:**
- Modify: `packages/db/src/schema.ts:152-157` (the `tenantMembers` index block)
- Create: `packages/db/drizzle/0013_*.sql` (generated — do not hand-write)

**Interfaces:**
- Produces: `tenant_members` allows many rows per `user_id`; a plain (non-unique) index `tenant_members_user_idx` remains for membership-discovery lookups. Later tasks rely on inserting a second membership for the same user.

- [ ] **Step 1: Change the index in the Drizzle schema**

In `packages/db/src/schema.ts`, inside the `tenantMembers` table's third argument, replace:

```ts
    // One tenant per user in v1 (SPEC §12 scopes out multi-workspace roles).
    // Also the backstop against the concurrent-bootstrap double-provision race:
    // two racing first-bootstrap calls collide here instead of creating two tenants.
    uniqueIndex("tenant_members_user_idx").on(t.userId),
```

with:

```ts
    // v1.2 multi-workspace: one user may belong to MANY tenants (PK is
    // (tenant_id, user_id)). Plain index for membership discovery. The
    // double-provision race backstop the old UNIQUE index provided moved into
    // createTenantForUser (per-user advisory lock + in-tx membership count —
    // see @chaty/core/tenants).
    index("tenant_members_user_idx").on(t.userId),
```

Ensure `index` is present in the existing `drizzle-orm/pg-core` import at the top of the file (add it to the import list if missing; `uniqueIndex` stays — other tables use it).

- [ ] **Step 2: Generate the migration**

Run: `pnpm db:generate`
Expected: a new `packages/db/drizzle/0013_<name>.sql` containing `DROP INDEX "tenant_members_user_idx";` and `CREATE INDEX "tenant_members_user_idx" ON "tenant_members" ... ("user_id");` (exact syntax per drizzle-kit). Inspect the file — it must touch ONLY this index (no other DDL). If drizzle-kit emits anything else, stop and report.

- [ ] **Step 3: Typecheck**

Run: `pnpm --filter @chaty/db typecheck`
Expected: clean exit.

- [ ] **Step 4: Prove the migration applies and the old baseline holds**

Run: `pnpm test:isolation`
Expected: setup applies migration 0013 to `chaty_test` (its globalSetup runs `@chaty/db migrate -- --test`), then all 401 existing isolation tests pass. In particular `membership.test.ts` (self-select policy) and `migration-0011/0012.test.ts` must stay green.

- [ ] **Step 5: Commit**

```bash
git add packages/db/src/schema.ts packages/db/drizzle
git commit -m "feat(db): allow many workspaces per user — tenant_members_user_idx unique → plain index

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: `claimProvisioning` helper in @chaty/db (advisory lock + user GUC)

**Files:**
- Modify: `packages/db/src/index.ts` (add one exported function, next to `withUser`, which ends around line 236)

**Interfaces:**
- Consumes: `TenantTx` (exported type, `packages/db/src/index.ts:31`), the `sql` tag already imported by this file.
- Produces: `claimProvisioning(tx: TenantTx, userId: string): Promise<void>` — Task 3 calls it inside `withTenant` transactions. After it resolves: (a) the tx holds `pg_advisory_xact_lock` on a per-user key (concurrent provisioners for the SAME user serialize; lock releases at commit/rollback), and (b) `app.user_id` is set transaction-locally so `tenant_members`' `tenant_members_self_select` policy makes the user's own membership rows SELECT-visible inside this otherwise tenant-scoped tx.

- [ ] **Step 1: Implement**

Add to `packages/db/src/index.ts`, directly after `withUser`:

```ts
/**
 * Provisioning-transaction guard (v1.2 multi-workspace). Call FIRST inside the
 * withTenant(newTenantId, …) transaction that creates a workspace:
 *
 *  1. Takes pg_advisory_xact_lock on a per-user key, so two concurrent
 *     provisioning attempts for the same user serialize; the second acquires
 *     the lock only after the first COMMITs and therefore sees its membership
 *     row. This replaces the pre-v1.2 UNIQUE index on tenant_members(user_id)
 *     as the double-provision race backstop.
 *  2. Sets app.user_id transaction-locally (parameterized set_config), so the
 *     tenant_members_self_select policy makes the caller's OWN membership rows
 *     SELECT-visible for the workspace-count check — the tenant GUC alone only
 *     shows rows of the tenant being created.
 *  3. PRECONDITION (asserted, fail-loud): the transaction must run at READ
 *     COMMITTED. The loser-sees-winner guarantee in (1) relies on per-statement
 *     snapshots: under REPEATABLE READ the snapshot freezes at the tx's FIRST
 *     statement (withTenant's set_config), before this lock blocks, so the
 *     post-lock membership count would miss the winner's committed row and
 *     both provisions would commit. Nothing in the repo changes the default
 *     today; this assert turns any future default_transaction_isolation /
 *     drizzle isolationLevel change into an immediate error instead of a
 *     silent double-provision.
 *
 * userId is always the server-side session user id — never client input.
 */
export async function claimProvisioning(tx: TenantTx, userId: string): Promise<void> {
  const parsed = z.string().trim().min(1).max(255).safeParse(userId);
  if (!parsed.success) {
    throw new Error(
      `claimProvisioning: userId must be a non-empty string (≤255 chars), received ${JSON.stringify(userId)}`,
    );
  }
  const iso = await tx.execute(
    sql`select current_setting('transaction_isolation') as level`,
  );
  const level = (iso.rows[0] as { level: string }).level;
  if (level !== "read committed") {
    throw new Error(
      `claimProvisioning requires READ COMMITTED (the post-lock membership count must see rows committed while blocked on the advisory lock); transaction_isolation=${level}`,
    );
  }
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"chaty:provision:" + parsed.data}, 0))`,
  );
  await tx.execute(sql`select set_config('app.user_id', ${parsed.data}, true)`);
}
```

Match the file's existing validation style: it already imports `z` for `withTenant`/`withUser` — reuse whatever schema/constant `withUser` uses for its userId validation if one is named (read `withUser` at line 212 first and mirror it exactly rather than duplicating).

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter @chaty/db typecheck`
Expected: clean exit. (Behavioral proof lands with Task 3's race test — this helper is only observable through a real transaction.)

- [ ] **Step 3: Commit**

```bash
git add packages/db/src/index.ts
git commit -m "feat(db): claimProvisioning — per-user advisory lock + user GUC for workspace provisioning

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: Core — multi-membership resolution + race-proof workspace cap

**Files:**
- Modify: `packages/core/src/tenants/index.ts`
- Test: `tests/isolation/multi-workspace.test.ts` (create)

**Interfaces:**
- Consumes: `claimProvisioning(tx, userId)` from `@chaty/db` (Task 2); existing `withTenant`, `withUser`, `tenantMembers`, `tenants` imports already in the file.
- Produces (all exported from `@chaty/core/tenants`, used by Tasks 4-6):
  - `resolveMembershipForUser(userId: string, tenantId: string): Promise<TenantMembership | null>` — authoritative single-tenant membership check under RLS; `null` for foreign/unknown/malformed tenantId (never throws on bad tenantId).
  - `resolveTenantsForUser(userId: string): Promise<TenantMembership[]>` — all verified memberships, ordered by `tenant.createdAt` ascending with tenant id tie-break (a total order — the default workspace is deterministic even for same-ms creations).
  - `resolveTenantForUser(userId)` — unchanged signature; now returns the FIRST element of the same ordering (refactored to reuse the above).
  - `class WorkspaceLimitError extends Error { readonly limit: number }`.
  - `MAX_WORKSPACES_PER_USER = 10` (exported const).
  - `CreateTenantOptions` gains `maxWorkspaces?: number` — when set, `createTenantForUser` enforces the cap race-proof inside the provisioning transaction and throws `WorkspaceLimitError` when the user already has ≥ that many memberships.

- [ ] **Step 1: Write the failing tests**

Create `tests/isolation/multi-workspace.test.ts`:

```ts
/**
 * v1.2 multi-workspace — DB-level guarantees:
 *  1. One user can hold memberships in several tenants (unique index gone).
 *  2. resolveMembershipForUser: own tenant → membership; foreign/unknown/
 *     malformed tenant id → null (indistinguishable, fail-closed).
 *  3. resolveTenantsForUser: exactly the caller's verified memberships,
 *     createdAt-ascending; resolveTenantForUser === first of that list.
 *  4. createTenantForUser maxWorkspaces cap is race-proof: two CONCURRENT
 *     calls with maxWorkspaces:1 for a fresh user yield exactly one tenant
 *     (advisory lock serializes; loser gets WorkspaceLimitError). This is the
 *     replacement for the dropped unique-index backstop.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePools } from "@chaty/db";
import {
  createTenantForUser,
  resolveMembershipForUser,
  resolveTenantForUser,
  resolveTenantsForUser,
  WorkspaceLimitError,
} from "@chaty/core/tenants";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";

const USER_MULTI = "iso-user-multi-workspace";
const USER_RACE = "iso-user-provision-race";

beforeAll(async () => {
  for (const [id, email] of [
    [USER_MULTI, "multi-ws@iso.test"],
    [USER_RACE, "race-ws@iso.test"],
  ] as const) {
    await adminPool().query(
      `insert into "user" (id, name, email, email_verified)
       values ($1, $1, $2, true)
       on conflict (id) do nothing`,
      [id, email],
    );
  }
});

afterAll(async () => {
  await closePools();
  await closeHelperPools();
});

describe("multi-membership resolution", () => {
  it("one user can own two workspaces; resolveTenantsForUser returns both, createdAt-ascending", async () => {
    const first = await createTenantForUser(USER_MULTI, {
      name: "Multi Shop One",
      currency: "USD",
    });
    const second = await createTenantForUser(USER_MULTI, {
      name: "Multi Shop Two",
      currency: "GEL",
    });
    expect(second.id).not.toBe(first.id);

    const memberships = await resolveTenantsForUser(USER_MULTI);
    // Order-independent membership check first (createdAt can tie at ms
    // precision), then a determinism check: the ordering is a total order
    // (createdAt, then tenant id), so a second resolve returns the SAME order.
    const ids = memberships.map((m) => m.tenant.id);
    expect([...ids].sort()).toEqual([first.id, second.id].sort());
    expect(memberships.every((m) => m.role === "owner")).toBe(true);
    const again = await resolveTenantsForUser(USER_MULTI);
    expect(again.map((m) => m.tenant.id)).toEqual(ids);
  });

  it("resolveTenantForUser returns the first-created workspace (stable default)", async () => {
    const memberships = await resolveTenantsForUser(USER_MULTI);
    const single = await resolveTenantForUser(USER_MULTI);
    expect(single?.tenant.id).toBe(memberships[0]!.tenant.id);
  });

  it("resolveMembershipForUser: own tenant → membership; foreign, unknown, and malformed ids → null", async () => {
    const memberships = await resolveTenantsForUser(USER_MULTI);
    const own = await resolveMembershipForUser(USER_MULTI, memberships[0]!.tenant.id);
    expect(own?.role).toBe("owner");
    expect(own?.tenant.id).toBe(memberships[0]!.tenant.id);

    // TENANT_A.tenantId: a REAL, existing tenant USER_MULTI is NOT a member
    // of — the null must come from the RLS membership check, not the uuid
    // guard (SeededTenant is an object; its id string is .tenantId).
    expect(
      await resolveMembershipForUser(USER_MULTI, TENANT_A.tenantId),
    ).toBeNull();
    expect(
      await resolveMembershipForUser(USER_MULTI, crypto.randomUUID()),
    ).toBeNull();
    expect(await resolveMembershipForUser(USER_MULTI, "not-a-uuid")).toBeNull();
  });
});

describe("maxWorkspaces cap (the race backstop)", () => {
  it("two CONCURRENT maxWorkspaces:1 provisions for a fresh user → exactly one tenant + one WorkspaceLimitError", async () => {
    const results = await Promise.allSettled([
      createTenantForUser(
        USER_RACE,
        { name: "Race Shop A", currency: "USD" },
        { maxWorkspaces: 1 },
      ),
      createTenantForUser(
        USER_RACE,
        { name: "Race Shop B", currency: "USD" },
        { maxWorkspaces: 1 },
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      WorkspaceLimitError,
    );

    const memberships = await resolveTenantsForUser(USER_RACE);
    expect(memberships).toHaveLength(1);
  });

  it("sequential provision under the cap succeeds; at the cap throws WorkspaceLimitError with the limit", async () => {
    // USER_RACE has exactly 1 workspace from the race test above.
    const second = await createTenantForUser(
      USER_RACE,
      { name: "Race Shop C", currency: "EUR" },
      { maxWorkspaces: 2 },
    );
    expect(second.id).toBeTruthy();

    await expect(
      createTenantForUser(
        USER_RACE,
        { name: "Race Shop D", currency: "EUR" },
        { maxWorkspaces: 2 },
      ),
    ).rejects.toMatchObject({ name: "WorkspaceLimitError", limit: 2 });
  });
});
```

- [ ] **Step 2: Run the new file to verify it fails**

Run: `pnpm test:isolation -- multi-workspace` (the root script forwards args to `vitest run` in `tests/isolation`; package name is `@chaty/isolation-tests`).
Expected: FAIL — `resolveMembershipForUser`, `resolveTenantsForUser`, `WorkspaceLimitError` are not exported (TS/import errors).

- [ ] **Step 3: Implement in `packages/core/src/tenants/index.ts`**

3a. Add `claimProvisioning` to the existing `@chaty/db` import:

```ts
import { claimProvisioning, tenantMembers, tenants, withTenant, withUser } from "@chaty/db";
```

3b. Add the error class and cap const (near `CreateTenantOptions`):

```ts
/** v1.2: hard cap on workspaces one account can create (anti-abuse; SPEC §10). */
export const MAX_WORKSPACES_PER_USER = 10;

/** Thrown by createTenantForUser when options.maxWorkspaces is reached. */
export class WorkspaceLimitError extends Error {
  constructor(readonly limit: number) {
    super(`workspace limit reached (${limit})`);
    this.name = "WorkspaceLimitError";
  }
}
```

3c. Extend `CreateTenantOptions`:

```ts
export interface CreateTenantOptions {
  provisionKey?: (tenantId: string) => Promise<string | null>;
  /**
   * v1.2: enforce "at most N workspaces for this user", race-proof, INSIDE the
   * provisioning transaction: claimProvisioning takes a per-user advisory
   * xact-lock (concurrent provisions serialize; the loser sees the winner's
   * committed membership — valid because claimProvisioning asserts READ
   * COMMITTED, where each post-lock statement takes a fresh snapshot) and
   * sets app.user_id so the self-select policy makes
   * the user's own membership rows countable. Throws WorkspaceLimitError at
   * the cap. Omit = no cap (trusted internal callers only — e.g. seeds).
   */
  maxWorkspaces?: number;
}
```

3d. In `createTenantForUser`, inside the `withTenant(id, …)` callback, BEFORE the `tenants` INSERT, add:

```ts
        if (options.maxWorkspaces !== undefined) {
          await claimProvisioning(tx, uid);
          const mine = await tx.query.tenantMembers.findMany({
            columns: { tenantId: true },
            where: (members, { eq }) => eq(members.userId, uid),
          });
          if (mine.length >= options.maxWorkspaces) {
            throw new WorkspaceLimitError(options.maxWorkspaces);
          }
        }
```

(No change to the catch: `WorkspaceLimitError` is not a 23505, so `isUniqueViolation` is false and it rethrows out of the retry loop immediately — verify by reading the loop.)

3e. Add `resolveMembershipForUser` (this is the VERIFICATION half of the existing `resolveTenantForUser`, extracted):

```ts
/**
 * Authoritative membership check for ONE (user, tenant) pair, under the
 * tenant's own RLS context. Returns null for a foreign, unknown, or malformed
 * tenantId — indistinguishable by design (SPEC §13/§14). This is the ONLY
 * function that may turn a client-influenced tenant id (the active-workspace
 * cookie) into a TenantContext — never trust the id without this check.
 */
export async function resolveMembershipForUser(
  userId: string,
  tenantId: string,
): Promise<TenantMembership | null> {
  const uid = userIdSchema.parse(userId);
  const parsedTenant = z.uuid().safeParse(tenantId);
  if (!parsedTenant.success) return null;
  const tid = parsedTenant.data;
  return withTenant(tid, async (tx) => {
    const member = await tx.query.tenantMembers.findFirst({
      columns: { role: true },
      where: (members, { and, eq }) =>
        and(eq(members.tenantId, tid), eq(members.userId, uid)),
    });
    if (!member) return null;
    const tenant = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tid),
    });
    if (!tenant) return null;
    return { tenant, role: member.role };
  });
}
```

3f. Add `resolveTenantsForUser` and refactor `resolveTenantForUser` on top of both (keep the existing discovery/verify doc comment, updated):

```ts
/**
 * All verified memberships for a session user, ordered by tenant.createdAt
 * ascending with tenant id as the tie-break — a TOTAL order, so the default
 * workspace (first element) is stable even for same-millisecond creations
 * (timestamptz microseconds truncate to ms in JS Dates). Same discovery/verify
 * split as resolveTenantForUser: withUser discovery is non-authoritative;
 * every candidate is re-verified under its own tenant RLS context.
 */
export async function resolveTenantsForUser(
  userId: string,
): Promise<TenantMembership[]> {
  const uid = userIdSchema.parse(userId);
  const candidates = await withUser(uid, (tx) =>
    tx.query.tenantMembers.findMany({
      columns: { tenantId: true },
      where: (members, { eq }) => eq(members.userId, uid),
      orderBy: (members, { asc }) => [asc(members.tenantId)],
    }),
  );
  const memberships: TenantMembership[] = [];
  for (const candidate of candidates) {
    const membership = await resolveMembershipForUser(uid, candidate.tenantId);
    if (membership) memberships.push(membership);
  }
  memberships.sort(
    (a, b) =>
      a.tenant.createdAt.getTime() - b.tenant.createdAt.getTime() ||
      a.tenant.id.localeCompare(b.tenant.id),
  );
  return memberships;
}
```

Replace the BODY of `resolveTenantForUser` (keep signature + doc comment) with:

```ts
export async function resolveTenantForUser(
  userId: string,
): Promise<TenantMembership | null> {
  const memberships = await resolveTenantsForUser(userId);
  return memberships[0] ?? null;
}
```

- [ ] **Step 4: Typecheck + run the new tests**

Run: `pnpm --filter @chaty/core typecheck && pnpm --filter @chaty/isolation-tests typecheck && pnpm test:isolation`
Expected: both typechecks clean; the whole isolation suite passes INCLUDING the new `multi-workspace.test.ts` (401 + new tests). `membership.test.ts` still green (it asserts `resolveTenantForUser` returns the caller's own tenant — the refactor must not change that).

- [ ] **Step 5: Run the core unit suite (no regressions) — chaty_test override is MANDATORY (Global Constraints)**

Run:
```bash
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/core test
```
Expected: 509 passing.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/tenants/index.ts tests/isolation/multi-workspace.test.ts
git commit -m "feat(core): multi-workspace membership resolution + race-proof maxWorkspaces cap

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: Bootstrap route — swap the dropped-index backstop for the in-tx cap

**Files:**
- Modify: `apps/web/src/app/api/admin/bootstrap/route.ts`

**Interfaces:**
- Consumes: `WorkspaceLimitError` and `createTenantForUser(uid, input, { maxWorkspaces: 1 })` from Task 3.
- Produces: unchanged HTTP contract — `POST /api/admin/bootstrap` still returns 201 `{ tenant, role: "owner" }` on first provision and 409 `already_provisioned` + own tenant on any subsequent/racing call. (The existing http.test.ts "bootstrap double-call → 409" test pins this.)

- [ ] **Step 1: Implement**

In `apps/web/src/app/api/admin/bootstrap/route.ts`:

1a. Extend the `@chaty/core/tenants` import with `WorkspaceLimitError`.

1b. Keep the existing `resolveTenantForUser` pre-check (fast path, returns the tenant in the 409 body). Replace the `createTenantForUser` call + surrounding code:

```ts
    let tenant;
    try {
      tenant = await createTenantForUser(
        user.id,
        {
          name: parsed.data.businessName,
          currency: parsed.data.currency,
        },
        {
          provisionKey: (tenantId) => ensureTenantKey(tenantId),
          // Bootstrap provisions the FIRST workspace only (additional
          // workspaces go through POST /api/admin/workspaces). maxWorkspaces:1
          // is also the race-proof replacement for the pre-v1.2 unique index:
          // two racing first-bootstraps serialize on the per-user advisory
          // lock and the loser lands in the catch below.
          maxWorkspaces: 1,
        },
      );
    } catch (error) {
      if (error instanceof WorkspaceLimitError) {
        const raced = await resolveTenantForUser(user.id);
        return NextResponse.json(
          {
            error: "already_provisioned",
            message: "This account already has a workspace.",
            ...(raced ? { tenant: toTenantProfile(raced.tenant) } : {}),
          },
          { status: 409 },
        );
      }
      throw error;
    }
    return NextResponse.json(
      { tenant: toTenantProfile(tenant), role: "owner" },
      { status: 201 },
    );
```

1c. Update the route's header comment: delete the "(Known gap … unique index … backstop)" paragraph and replace with one line: `Race-proof: createTenantForUser({ maxWorkspaces: 1 }) serializes concurrent first-bootstraps on a per-user advisory lock — the loser gets 409 with the winner's tenant.`

- [ ] **Step 2: Typecheck + targeted test**

Run: `pnpm --filter @chaty/web typecheck && pnpm test:isolation -- http.test`
Expected: clean; the signup/bootstrap/409 tests in `http.test.ts` pass unchanged.

- [ ] **Step 3: Commit**

```bash
git add "apps/web/src/app/api/admin/bootstrap/route.ts"
git commit -m "feat(web): bootstrap uses in-tx maxWorkspaces:1 as the double-provision race backstop

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 5: Guard — cookie-selected active workspace in `requireTenant()`

**Files:**
- Modify: `apps/web/src/lib/guard.ts`

**Interfaces:**
- Consumes: `resolveMembershipForUser`, `resolveTenantForUser` from Task 3; `cookies` from `next/headers`.
- Produces (Task 6 + frontend rely on these):
  - `ACTIVE_WORKSPACE_COOKIE = "chaty_active_ws"` (exported const).
  - `activeWorkspaceCookieOptions(): { httpOnly: true; sameSite: "lax"; secure: boolean; path: "/"; maxAge: number }` (exported).
  - `WORKSPACE_ASSERT_HEADER = "x-chaty-workspace"` (exported const).
  - `GuardError` status union extended with `409` (guardResponse already maps any GuardError status generically — verified at `guard.ts:83-90`).
  - `requireTenant()` — same signature/return; now honors the cookie IFF it names one of the caller's own verified memberships, else falls back to the first membership. If the request carries the `X-Chaty-Workspace` header and it differs from the resolved tenant, throws `GuardError(409, "workspace_changed", …)` — a stale tab asserting the workspace it was composed against never silently writes into a different (own) workspace. Header absent → legacy behavior. Unauth/no-membership behavior unchanged (401 / 403 `no_tenant`).

- [ ] **Step 1: Implement**

In `apps/web/src/lib/guard.ts`:

1a. Extend imports:

```ts
import { resolveMembershipForUser, resolveTenantForUser, type Tenant } from "@chaty/core/tenants";
import { cookies, headers } from "next/headers";
```

1b. Add above `requireTenant`:

```ts
/**
 * v1.2 multi-workspace: the active workspace is an HttpOnly cookie holding a
 * tenant id. The cookie is a HINT, not an authority — requireTenant honors it
 * only after resolveMembershipForUser re-verifies it against the session
 * user's own memberships under that tenant's RLS context. A forged, stale, or
 * foreign value silently falls back to the first membership (fail-closed; a
 * foreign tenant reads as nonexistent, per the isolation convention).
 * HttpOnly because nothing client-side needs to read it; unsigned because the
 * server-side membership check is the integrity guarantee.
 */
export const ACTIVE_WORKSPACE_COOKIE = "chaty_active_ws";

/**
 * Optional client echo of the workspace the UI believes is active. The cookie
 * is ambient across tabs, so a tab still rendering workspace A can otherwise
 * compose a write that lands in workspace B after another tab switched. A
 * request carrying this header 409s when it disagrees with the resolved
 * tenant; absent header = legacy behavior. Both values are the user's OWN
 * workspaces either way — this is misdirection protection, not isolation.
 */
export const WORKSPACE_ASSERT_HEADER = "x-chaty-workspace";

export function activeWorkspaceCookieOptions() {
  return {
    httpOnly: true as const,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/" as const,
    maxAge: 60 * 60 * 24 * 365,
  };
}
```

Extend `GuardError`'s status union (`guard.ts:24`) from `401 | 403 | 404` to `401 | 403 | 404 | 409` — `guardResponse` needs no change (it maps `error.status` generically).

1c. Replace the membership resolution inside `requireTenant` (keep everything else — GuardError, `tagTenantScope`, return shape):

```ts
export async function requireTenant(): Promise<TenantContext> {
  const { user, session } = await requireSession();

  let membership = null;
  const active = (await cookies()).get(ACTIVE_WORKSPACE_COOKIE)?.value;
  if (active) {
    membership = await resolveMembershipForUser(user.id, active);
  }
  membership ??= await resolveTenantForUser(user.id);

  if (!membership) {
    throw new GuardError(
      403,
      "no_tenant",
      "Your account has no workspace yet — complete onboarding first.",
    );
  }

  // Stale-tab misdirection belt: if the client asserts which workspace it was
  // composed against and it disagrees with the resolution, refuse rather than
  // write into the wrong (own) workspace. Absent header → legacy behavior.
  const asserted = (await headers()).get(WORKSPACE_ASSERT_HEADER);
  if (asserted && asserted !== membership.tenant.id) {
    throw new GuardError(
      409,
      "workspace_changed",
      "The active workspace changed in another tab — reload and retry.",
    );
  }

  await tagTenantScope(membership.tenant.id);
  return { user, session, tenant: membership.tenant, role: membership.role };
}
```

(`resolveMembershipForUser` already returns `null` for malformed ids — no extra validation here. `headers` is already imported in guard.ts.)

- [ ] **Step 2: Typecheck + web suite**

Run:
```bash
pnpm --filter @chaty/web typecheck
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test
```
Expected: clean; 318 web tests pass (no cookie/header → identical behavior to before; behavioral proof of the cookie + 409 paths is Task 6's http tests).

- [ ] **Step 3: Commit**

```bash
git add apps/web/src/lib/guard.ts
git commit -m "feat(web): requireTenant honors verified active-workspace cookie, fail-closed fallback

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 6: Workspace API routes + the HTTP isolation matrix (TDD)

**Files:**
- Create: `apps/web/src/app/api/admin/workspaces/route.ts` (GET list, POST create)
- Create: `apps/web/src/app/api/admin/workspaces/switch/route.ts` (POST)
- Modify: `tests/isolation/http.test.ts` (3 new `COVERED_ENDPOINTS` entries — mandatory, see Step 4.5)
- Modify: `tests/isolation/http-chat.test.ts` (same 3 pairs in its `COVERED_ALL` full-surface list)
- Modify: `tests/isolation/http-helpers.ts` (optional `extraHeaders` param on `api()` for the 409-header test)
- Test: `tests/isolation/http-workspaces.test.ts` (create)

**Interfaces:**
- Consumes: Task 3 core functions, Task 5 guard exports, `bootstrapAntiAbuse` from `apps/web/src/app/api/admin/bootstrap/_guard` (reused for POST create), `ensureTenantKey` from `@chaty/agent/model`, http-test plumbing from `tests/isolation/http-helpers.ts` (`startWebServer`, `api`, `CookieJar`).
- Produces the HTTP contract the frontend (Task 7) consumes:
  - `GET /api/admin/workspaces` → 200 `{ workspaces: Array<{ tenant: TenantProfile; role: string; active: boolean }> }` (empty array when un-provisioned; exactly one `active: true` otherwise).
  - `POST /api/admin/workspaces` body `{ businessName, currency, turnstileToken? }` → 201 `{ tenant, role: "owner" }` + sets the active cookie to the new workspace; 409 `{ error: "workspace_limit", limit }` at the cap.
  - `POST /api/admin/workspaces/switch` body `{ tenantId: uuid }` → 200 `{ tenant, role }` + sets cookie; 404 `not_found` for foreign/unknown tenant (indistinguishable).

Note on the route inventory guards — **coverage is NOT automatic**: BOTH `tests/isolation/http.test.ts` (hand-maintained `COVERED_ENDPOINTS` + an admin inventory guard at `:1004-1028` that diffs it against filesystem discovery) and `tests/isolation/http-chat.test.ts` (hand-maintained `COVERED_ALL` + its full-surface guard) hard-FAIL the moment the two new route files land on disk, until the three new `(method, route)` pairs are added to both lists. The unauthenticated-401 sweep in http.test.ts also iterates only `COVERED_ENDPOINTS`, so the new routes get 401-probe coverage only via those entries. Step 4.5 below is therefore mandatory, not a contingency.

- [ ] **Step 1: Write the failing HTTP test**

Create `tests/isolation/http-workspaces.test.ts`:

```ts
/**
 * v1.2 multi-workspace — the HTTP isolation matrix for workspace switching:
 *
 *   1. Owner creates a second workspace → both listed, new one active.
 *   2. Switch changes what GET /api/admin/tenant returns; data reads follow.
 *   3. Switching to ANOTHER USER'S tenant id → 404 (indistinguishable from
 *      nonexistent) and the active workspace does NOT change.
 *   4. A FORGED active-workspace cookie naming a foreign tenant falls back to
 *      the user's own first workspace — never foreign data (fail-closed).
 *   5. Workspace list never leaks foreign tenants.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  CookieJar,
  startWebServer,
  type WebServer,
} from "./http-helpers.js";

const PASSWORD = "correct-horse-battery";
const run = Date.now().toString(36);
const emailA = `ws-a-${run}@iso.test`;
const emailB = `ws-b-${run}@iso.test`;

const jarA = new CookieJar();
const jarB = new CookieJar();

let server: WebServer | undefined;
let shop1Id = "";
let shop2Id = "";
let tenantBId = "";

function rec(v: unknown): Record<string, unknown> {
  return (v ?? {}) as Record<string, unknown>;
}
function tenantOf(res: { body: unknown }): Record<string, unknown> {
  return rec(rec(res.body)["tenant"]);
}

describe("multi-workspace over HTTP", () => {
  beforeAll(async () => {
    server = await startWebServer();

    for (const [jar, email, name] of [
      [jarA, emailA, "WS User A"],
      [jarB, emailB, "WS User B"],
    ] as const) {
      const signup = await api(jar, "POST", "/api/auth/sign-up/email", {
        name,
        email,
        password: PASSWORD,
      });
      expect(signup.status, JSON.stringify(signup.body)).toBe(200);
    }
    const bootA = await api(jarA, "POST", "/api/admin/bootstrap", {
      businessName: "WS Shop One",
      currency: "USD",
    });
    expect(bootA.status, JSON.stringify(bootA.body)).toBe(201);
    shop1Id = tenantOf(bootA)["id"] as string;

    const bootB = await api(jarB, "POST", "/api/admin/bootstrap", {
      businessName: "WS Foreign",
      currency: "GEL",
    });
    expect(bootB.status, JSON.stringify(bootB.body)).toBe(201);
    tenantBId = tenantOf(bootB)["id"] as string;
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
  }, 30_000);

  it("GET /api/admin/workspaces lists exactly the caller's workspaces", async () => {
    const res = await api(jarA, "GET", "/api/admin/workspaces");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const list = rec(res.body)["workspaces"] as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(rec(list[0]!["tenant"])["id"]).toBe(shop1Id);
    expect(list[0]!["active"]).toBe(true);
  });

  it("POST /api/admin/workspaces creates a second workspace and makes it active", async () => {
    const res = await api(jarA, "POST", "/api/admin/workspaces", {
      businessName: "WS Shop Two",
      currency: "EUR",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(rec(res.body)["role"]).toBe("owner");
    shop2Id = tenantOf(res)["id"] as string;
    expect(shop2Id).not.toBe(shop1Id);

    const now = await api(jarA, "GET", "/api/admin/tenant");
    expect(tenantOf(now)["id"]).toBe(shop2Id);

    const list = await api(jarA, "GET", "/api/admin/workspaces");
    const ws = rec(list.body)["workspaces"] as Array<Record<string, unknown>>;
    expect(ws).toHaveLength(2);
    expect(ws.filter((w) => w["active"] === true)).toHaveLength(1);
    expect(
      rec(ws.find((w) => w["active"] === true)!["tenant"])["id"],
    ).toBe(shop2Id);
  });

  it("workspace data is separated: a product created in shop 2 is invisible after switching to shop 1", async () => {
    // Same body shape http.test.ts uses (strict schema: name + variants).
    const created = await api(jarA, "POST", "/api/admin/products", {
      name: "Only In Shop Two",
      variants: [{ price: "5.00" }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const back = await api(jarA, "POST", "/api/admin/workspaces/switch", {
      tenantId: shop1Id,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(tenantOf(back)["id"]).toBe(shop1Id);

    // List envelope per http.test.ts's itemsOf(): { items: [...], total }.
    const products = await api(jarA, "GET", "/api/admin/products");
    expect(products.status).toBe(200);
    const items = rec(products.body)["items"] as Array<Record<string, unknown>>;
    expect(items.filter((p) => p["name"] === "Only In Shop Two")).toEqual([]);
  });

  it("switching to another user's tenant → 404, active workspace unchanged", async () => {
    const res = await api(jarA, "POST", "/api/admin/workspaces/switch", {
      tenantId: tenantBId,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(404);

    const still = await api(jarA, "GET", "/api/admin/tenant");
    expect(tenantOf(still)["id"]).toBe(shop1Id);
  });

  it("a FORGED active-workspace cookie naming a foreign tenant falls back to own data", async () => {
    jarA.absorb(
      new Response(null, {
        headers: { "set-cookie": `chaty_active_ws=${tenantBId}; Path=/` },
      }),
    );
    const res = await api(jarA, "GET", "/api/admin/tenant");
    expect(res.status).toBe(200);
    // Fallback = first-created workspace, and NEVER tenant B.
    expect(tenantOf(res)["id"]).toBe(shop1Id);

    // restore a legitimate selection for any later assertions
    const fix = await api(jarA, "POST", "/api/admin/workspaces/switch", {
      tenantId: shop1Id,
    });
    expect(fix.status).toBe(200);
  });

  it("user B's workspace list never contains user A's tenants", async () => {
    const res = await api(jarB, "GET", "/api/admin/workspaces");
    const list = rec(res.body)["workspaces"] as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(rec(list[0]!["tenant"])["id"]).toBe(tenantBId);
  });
});
```

All API shapes in this test are verified against the existing suite: the product POST body (`{ name, variants: [{ price }] }`) and the `{ items, total }` list envelope match `tests/isolation/http.test.ts`'s own product tests, and `WebServer` (with `stop()`) is the exported interface at `tests/isolation/http-helpers.ts:116`.

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm test:isolation -- http-workspaces`
Expected: FAIL — `GET /api/admin/workspaces` returns 404 (route does not exist).

- [ ] **Step 3: Implement `apps/web/src/app/api/admin/workspaces/route.ts`**

```ts
/**
 * v1.2 multi-workspace.
 *
 * GET  → the caller's verified workspaces, each with role + active flag.
 *        `active` mirrors requireTenant's resolution exactly: the cookie if it
 *        names one of the caller's own memberships, else the first-created.
 * POST → provision an ADDITIONAL workspace (bootstrap stays first-workspace-
 *        only). Same anti-abuse gate as bootstrap (§10: per-IP cap +
 *        Turnstile), capped at MAX_WORKSPACES_PER_USER race-proof inside the
 *        provisioning transaction. On success the new workspace becomes
 *        active (cookie set on the response).
 */
import {
  createTenantForUser,
  currencySchema,
  MAX_WORKSPACES_PER_USER,
  resolveTenantsForUser,
  toTenantProfile,
  WorkspaceLimitError,
} from "@chaty/core/tenants";
import { ensureTenantKey } from "@chaty/agent/model";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ACTIVE_WORKSPACE_COOKIE,
  activeWorkspaceCookieOptions,
  guardResponse,
  requireSession,
} from "../../../../lib/guard";
import { rateLimiter } from "../../../../lib/chat/rate-limit";
import { verifyTurnstile } from "../../../../lib/chat/turnstile";
import { bootstrapAntiAbuse } from "../bootstrap/_guard";

export async function GET(): Promise<NextResponse> {
  try {
    const { user } = await requireSession();
    const memberships = await resolveTenantsForUser(user.id);

    const cookieValue = (await cookies()).get(ACTIVE_WORKSPACE_COOKIE)?.value;
    const activeId =
      memberships.find((m) => m.tenant.id === cookieValue)?.tenant.id ??
      memberships[0]?.tenant.id;

    return NextResponse.json({
      workspaces: memberships.map((m) => ({
        tenant: toTenantProfile(m.tenant),
        role: m.role,
        active: m.tenant.id === activeId,
      })),
    });
  } catch (error) {
    return guardResponse(error);
  }
}

const createWorkspaceSchema = z.strictObject({
  businessName: z.string().trim().min(1).max(120),
  currency: currencySchema,
  turnstileToken: z.string().min(1).max(4096).optional(),
});

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { user } = await requireSession();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }
    const parsed = createWorkspaceSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_body",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    const blocked = await bootstrapAntiAbuse(
      request.headers,
      parsed.data.turnstileToken,
      { rateLimiter, verifyTurnstile, env: process.env },
    );
    if (blocked) return blocked;

    let tenant;
    try {
      tenant = await createTenantForUser(
        user.id,
        { name: parsed.data.businessName, currency: parsed.data.currency },
        {
          provisionKey: (tenantId) => ensureTenantKey(tenantId),
          maxWorkspaces: MAX_WORKSPACES_PER_USER,
        },
      );
    } catch (error) {
      if (error instanceof WorkspaceLimitError) {
        return NextResponse.json(
          {
            error: "workspace_limit",
            message: `This account already has the maximum of ${error.limit} workspaces.`,
            limit: error.limit,
          },
          { status: 409 },
        );
      }
      throw error;
    }

    const response = NextResponse.json(
      { tenant: toTenantProfile(tenant), role: "owner" },
      { status: 201 },
    );
    response.cookies.set(
      ACTIVE_WORKSPACE_COOKIE,
      tenant.id,
      activeWorkspaceCookieOptions(),
    );
    return response;
  } catch (error) {
    return guardResponse(error);
  }
}
```

- [ ] **Step 4: Implement `apps/web/src/app/api/admin/workspaces/switch/route.ts`**

```ts
/**
 * POST /api/admin/workspaces/switch — select the active workspace.
 * Membership is verified under the target tenant's RLS context BEFORE the
 * cookie is set; a foreign or unknown tenant id is a 404, indistinguishable
 * from nonexistent (isolation convention). The cookie is only ever written
 * here and by workspace creation — never from unverified input.
 */
import {
  resolveMembershipForUser,
  toTenantProfile,
} from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  ACTIVE_WORKSPACE_COOKIE,
  activeWorkspaceCookieOptions,
  GuardError,
  guardResponse,
  requireSession,
} from "../../../../../lib/guard";

const switchSchema = z.strictObject({ tenantId: z.uuid() });

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { user } = await requireSession();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }
    const parsed = switchSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "invalid_body", message: "tenantId must be a UUID." },
        { status: 400 },
      );
    }

    const membership = await resolveMembershipForUser(
      user.id,
      parsed.data.tenantId,
    );
    if (!membership) {
      throw new GuardError(404, "not_found", "No such workspace.");
    }

    const response = NextResponse.json({
      tenant: toTenantProfile(membership.tenant),
      role: membership.role,
    });
    response.cookies.set(
      ACTIVE_WORKSPACE_COOKIE,
      membership.tenant.id,
      activeWorkspaceCookieOptions(),
    );
    return response;
  } catch (error) {
    return guardResponse(error);
  }
}
```

- [ ] **Step 4.5: Register the new routes in BOTH inventory lists (mandatory)**

In `tests/isolation/http.test.ts`, add three entries to `COVERED_ENDPOINTS` (mirror the `bootstrap` entry style at `:96`):

```ts
  { method: "GET",  route: "/api/admin/workspaces",        probePath: () => "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces",        probePath: () => "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces/switch", probePath: () => "/api/admin/workspaces/switch" },
```

In `tests/isolation/http-chat.test.ts`, add the same pairs to `COVERED_ALL`'s admin section (shape per its existing `{ method: "POST", route: "/api/admin/bootstrap" }` entry at `:492`), with a comment pointing at `http-workspaces.test.ts` for the cross-tenant matrix:

```ts
  // v1.2 multi-workspace — cross-tenant matrix in http-workspaces.test.ts
  { method: "GET",  route: "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces" },
  { method: "POST", route: "/api/admin/workspaces/switch" },
```

(The sanity-floor counts in both files are `>=` assertions — no change needed.)

Also extend `api()` in `tests/isolation/http-helpers.ts` with an optional headers param (backwards-compatible — existing call sites pass 4 args), needed by the 409-header test:

```ts
export async function api(
  jar: CookieJar | null,
  method: string,
  pathname: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...extraHeaders };
```

(only the signature and the `headers` initializer change — the rest of the function body stays as-is).

Then append one more test to `http-workspaces.test.ts` (after the forged-cookie test):

```ts
  it("X-Chaty-Workspace assertion: stale-tab header disagreeing with the active workspace → 409 workspace_changed", async () => {
    // jarA's active workspace is shop1 (restored above). A tab still
    // rendering shop2 echoes shop2 — the write must refuse, not misdirect.
    const res = await api(
      jarA,
      "GET",
      "/api/admin/tenant",
      undefined,
      { "x-chaty-workspace": shop2Id },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(rec(res.body)["error"]).toBe("workspace_changed");

    // Matching header → normal response (and absent header already covered
    // by every other test in this file).
    const ok = await api(
      jarA,
      "GET",
      "/api/admin/tenant",
      undefined,
      { "x-chaty-workspace": shop1Id },
    );
    expect(ok.status).toBe(200);
    expect(tenantOf(ok)["id"]).toBe(shop1Id);
  });
```

- [ ] **Step 5: Typecheck, then run the new suite to verify it passes**

Run: `pnpm --filter @chaty/web typecheck && pnpm --filter @chaty/isolation-tests typecheck && pnpm test:isolation -- http-workspaces`
Expected: typechecks clean; all http-workspaces tests PASS.

- [ ] **Step 6: Run the full isolation gate**

Run: `pnpm test:isolation`
Expected: everything green — the Step 4.5 entries put the three new endpoints through http.test.ts's unauthenticated-401 sweep, and both route-inventory guards pass. If either guard still reports a workspaces endpoint uncovered, the Step 4.5 entries are missing or their `(method, route)` keys are misspelled — fix the lists, don't weaken the routes. If a 401 probe fails, the route is doing work before `requireSession` — fix the route.

- [ ] **Step 7: Commit**

```bash
git add "apps/web/src/app/api/admin/workspaces" tests/isolation/http-workspaces.test.ts tests/isolation/http.test.ts tests/isolation/http-chat.test.ts tests/isolation/http-helpers.ts
git commit -m "feat(web): workspace list/create/switch endpoints + HTTP isolation matrix

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 7: Frontend — workspace switcher in the dashboard topbar

**Files:**
- Create: `apps/web/src/lib/workspaces.ts` (client API helpers + cross-tab broadcast)
- Create: `apps/web/src/components/dashboard/workspace-switcher.tsx`
- Modify: `apps/web/src/lib/api.ts` (workspace assertion header + `workspace_changed` recovery)
- Modify: `apps/web/src/components/ui/dropdown-menu.tsx` (className pass-through on the root — needed for topbar truncation)
- Modify: `apps/web/src/components/dashboard/shell.tsx` (topbar `workspaceName` block ~lines 203-207; assertion wiring; cross-tab listener)
- Modify: `apps/web/src/components/onboarding/onboarding-gate.tsx` (export the sessionStorage flag)

**Interfaces:**
- Consumes: Task 6 HTTP contract (incl. 409 `workspace_changed`); existing UI primitives `DropdownMenu*` and `Dialog` from `apps/web/src/components/ui/`; `apiFetch` from `@/lib/api`; `CURRENCIES` from `@/lib/format`; `TenantProfile` from `@chaty/core/tenants`.
- Produces: `<WorkspaceSwitcher fallbackName={string} />` used by the shell; `ONBOARDING_REDIRECT_FLAG` exported from onboarding-gate; `setAssertedWorkspace(id)` + automatic `X-Chaty-Workspace` header in `@/lib/api`; `announceWorkspaceChange()` / `onWorkspaceChange(cb)` in `@/lib/workspaces`.

Design note (from plan review): the active-workspace cookie is ambient across ALL tabs, so a switch in one tab would otherwise leave other tabs rendering workspace A while their writes land in workspace B. Three belts close this: (a) a switch/create navigates via **full page load** (`window.location.assign`) — no stale React Query cache can survive in the switching tab; (b) a **BroadcastChannel** message reloads every other dashboard tab; (c) every admin API request **echoes the workspace the tab believes is active** via `X-Chaty-Workspace`, and the server 409s on mismatch (Task 5) — the client reacts to `workspace_changed` by reloading. `queryClient.clear()` is deliberately NOT used for switching (a clear while the old page is mounted refetches every mounted query under the new cookie — flash of wrong-workspace/404 UI).

- [ ] **Step 1: Export the onboarding sessionStorage flag**

In `apps/web/src/components/onboarding/onboarding-gate.tsx`, replace:

```ts
const SESSION_FLAG = "chaty:onboarding-redirected";
```

with:

```ts
/** Exported so the workspace switcher can re-arm the gate after a switch. */
export const ONBOARDING_REDIRECT_FLAG = "chaty:onboarding-redirected";
```

and update the two `SESSION_FLAG` usages inside the effect to `ONBOARDING_REDIRECT_FLAG`.

- [ ] **Step 2: Create `apps/web/src/lib/workspaces.ts`**

```ts
/**
 * Client helpers for the v1.2 multi-workspace endpoints:
 *   GET  /api/admin/workspaces        → { workspaces: [{ tenant, role, active }] }
 *   POST /api/admin/workspaces        → create + activate a new workspace
 *   POST /api/admin/workspaces/switch → activate an existing workspace
 *
 * After ANY successful switch/create the caller MUST treat every cached
 * tenant-scoped query as invalid: queryClient.clear() + router.refresh().
 */
import type { TenantProfile } from "@chaty/core/tenants";

import { apiFetch } from "@/lib/api";

export interface WorkspaceEntry {
  tenant: TenantProfile;
  role: string;
  active: boolean;
}

export function listWorkspaces(): Promise<{ workspaces: WorkspaceEntry[] }> {
  return apiFetch<{ workspaces: WorkspaceEntry[] }>("/api/admin/workspaces");
}

export function switchWorkspace(
  tenantId: string,
): Promise<{ tenant: TenantProfile; role: string }> {
  return apiFetch("/api/admin/workspaces/switch", {
    method: "POST",
    body: JSON.stringify({ tenantId }),
  });
}

export interface CreateWorkspaceInput {
  businessName: string;
  currency: string;
}

export function createWorkspace(
  input: CreateWorkspaceInput,
): Promise<{ tenant: TenantProfile; role: string }> {
  return apiFetch("/api/admin/workspaces", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * Cross-tab invalidation. The active-workspace cookie is shared by every tab,
 * so after a switch/create all OTHER dashboard tabs must reload — otherwise
 * they keep rendering the old workspace while their requests hit the new one.
 * (BroadcastChannel does not deliver to the posting tab; the switching tab
 * navigates with a full page load anyway.)
 */
const WORKSPACE_CHANNEL = "chaty:workspace";

export function announceWorkspaceChange(): void {
  try {
    const channel = new BroadcastChannel(WORKSPACE_CHANNEL);
    channel.postMessage("changed");
    channel.close();
  } catch {
    // BroadcastChannel unavailable — the X-Chaty-Workspace 409 belt still
    // catches any stale-tab write server-side.
  }
}

/** Subscribe to switches made in other tabs; returns an unsubscribe fn. */
export function onWorkspaceChange(callback: () => void): () => void {
  try {
    const channel = new BroadcastChannel(WORKSPACE_CHANNEL);
    channel.onmessage = () => callback();
    return () => channel.close();
  } catch {
    return () => {};
  }
}
```

(`apiFetch` already sets `Content-Type: application/json` when a body is present and throws `ApiError` on non-2xx — verified in `apps/web/src/lib/api.ts`.)

- [ ] **Step 2.5: Workspace assertion plumbing in `apps/web/src/lib/api.ts`**

Add a module-level per-tab record of which workspace this tab believes is active, attach it to every `apiFetch` request, and treat a `workspace_changed` 409 as "this tab is stale — reload":

```ts
/**
 * v1.2 multi-workspace, stale-tab belt: the tab's believed-active workspace,
 * echoed on every admin request as X-Chaty-Workspace (server 409s on
 * mismatch — see requireTenant). Set by the dashboard shell whenever the
 * tenant query resolves; deliberately module-level PER TAB, because per-tab
 * staleness is exactly what the header detects.
 */
let assertedWorkspaceId: string | null = null;

export function setAssertedWorkspace(id: string | null): void {
  assertedWorkspaceId = id;
}
```

and inside `apiFetch`, extend the headers merge and the error path:

```ts
  const response = await fetch(input, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(assertedWorkspaceId
        ? { "X-Chaty-Workspace": assertedWorkspaceId }
        : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    const error = await readApiError(response);
    if (error.code === "workspace_changed" && typeof window !== "undefined") {
      // Another tab switched the active workspace — this tab's UI is stale.
      window.location.reload();
    }
    throw error;
  }
  return (await response.json()) as T;
```

- [ ] **Step 3: Create `apps/web/src/components/dashboard/workspace-switcher.tsx`**

Follow the shell's existing DropdownMenu + login page's form conventions:

```tsx
"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { toast } from "sonner";

import { ONBOARDING_REDIRECT_FLAG } from "@/components/onboarding/onboarding-gate";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { CURRENCIES } from "@/lib/format";
import {
  announceWorkspaceChange,
  createWorkspace,
  listWorkspaces,
  switchWorkspace,
} from "@/lib/workspaces";

/**
 * Topbar workspace switcher (v1.2 multi-workspace). Lists the account's
 * workspaces, switches the server-side active-workspace cookie, and offers
 * "New workspace". A switch/create leaves via a FULL page load (never a soft
 * navigation): every cached query and module-level assertion in this tab is
 * tenant-stale the instant the cookie flips, and a hard load resets all of it
 * atomically. Other tabs are reloaded via announceWorkspaceChange().
 */
export function WorkspaceSwitcher({ fallbackName }: { fallbackName: string }) {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const { data } = useQuery({
    queryKey: ["workspaces"],
    queryFn: listWorkspaces,
    staleTime: 60_000,
  });
  const workspaces = data?.workspaces ?? [];
  const active = workspaces.find((w) => w.active);

  function rearmOnboardingGate() {
    try {
      window.sessionStorage.removeItem(ONBOARDING_REDIRECT_FLAG);
    } catch {
      /* sessionStorage unavailable — the gate just stays disarmed */
    }
  }

  async function handleSwitch(tenantId: string) {
    if (busy || tenantId === active?.tenant.id) return;
    setBusy(true);
    try {
      await switchWorkspace(tenantId);
    } catch {
      toast.error("Could not switch workspace");
      setBusy(false);
      return;
    }
    rearmOnboardingGate();
    announceWorkspaceChange();
    window.location.assign("/overview");
    // no setBusy(false): the page is unloading
  }

  return (
    <>
      <DropdownMenu className="max-w-full">
        <DropdownMenuTrigger
          aria-label="Switch workspace"
          className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="truncate" title={active?.tenant.name ?? fallbackName}>
            {active?.tenant.name ?? fallbackName}
          </span>
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
          {workspaces.map((w) => (
            <DropdownMenuItem
              key={w.tenant.id}
              onSelect={() => void handleSwitch(w.tenant.id)}
            >
              <span className="max-w-52 truncate">{w.tenant.name}</span>
              {w.active ? <Check className="ml-auto size-4" aria-hidden /> : null}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
            <Plus aria-hidden />
            New workspace
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <CreateWorkspaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => {
          rearmOnboardingGate();
          announceWorkspaceChange();
          window.location.assign("/onboarding");
        }}
      />
    </>
  );
}

function CreateWorkspaceDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const [name, setName] = React.useState("");
  const [currency, setCurrency] = React.useState("GEL");
  const [submitting, setSubmitting] = React.useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length < 2) {
      toast.error("Enter the business name");
      return;
    }
    setSubmitting(true);
    try {
      await createWorkspace({ businessName: trimmed, currency });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not create workspace",
      );
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
    onOpenChange(false);
    setName("");
    onCreated();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>
            A separate shop or company — its own catalog, knowledge, agent,
            credits, and billing.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4" noValidate>
          <div className="flex flex-col gap-2">
            <Label htmlFor="ws-name">Business name</Label>
            <Input
              id="ws-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="My Second Shop"
              maxLength={120}
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="ws-currency">Default currency</Label>
            <Select
              id="ws-currency"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          </div>
          <Button type="submit" disabled={submitting} className="mt-2">
            {submitting ? "Creating…" : "Create workspace"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
```

Component APIs verified against the actual files: `Select` is a native-`<select>` wrapper (`React.ComponentProps<"select">` — `value`/`onChange`/`<option>` children are correct), and `Dialog` takes `{ open, onOpenChange, children }` with `DialogContent/Header/Title/Description` exports. `Label` exists in `components/ui/label.tsx`.

- [ ] **Step 3.5: className pass-through on the DropdownMenu root (truncation fix)**

The DropdownMenu root hard-codes `<div className="relative inline-block">` (`apps/web/src/components/ui/dropdown-menu.tsx:56`) with no className prop. An inline-block is shrink-to-fit: with a `whitespace-nowrap` trigger label its width is the FULL text width, so a long workspace name (names go up to 120 chars) would push the theme toggle/avatar out of the topbar instead of ellipsizing — the old block-level `<p className="truncate">` didn't have this problem because a block fills its parent. Fix at the source: give the root a className pass-through (default behavior unchanged for all existing call sites — `cn` is already imported in that file):

```tsx
export function DropdownMenu({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  // ...existing body unchanged...
  return (
    <DropdownContext.Provider value={value}>
      <div ref={rootRef} className={cn("relative inline-block", className)}>
        {children}
      </div>
    </DropdownContext.Provider>
  );
}
```

(Adapt to the file's actual component structure — only the props type and the root `<div>` className change.) The switcher passes `className="max-w-full"` (already in Step 3's JSX): clamped to the definite width of the surrounding `div.min-w-0.flex-1`, the trigger's `min-w-0` + span `truncate` now ellipsize correctly. Do NOT instead put `max-w-full` on the trigger button — a percentage max-width against a shrink-to-fit inline-block parent is circular.

- [ ] **Step 4: Mount it in the shell + wire the stale-tab belts**

In `apps/web/src/components/dashboard/shell.tsx`, add the imports:

```ts
import { WorkspaceSwitcher } from "@/components/dashboard/workspace-switcher";
import { setAssertedWorkspace } from "@/lib/api";
import { onWorkspaceChange } from "@/lib/workspaces";
```

Replace the topbar name block:

```tsx
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={workspaceName}>
              {workspaceName}
            </p>
          </div>
```

with:

```tsx
          <div className="min-w-0 flex-1">
            <WorkspaceSwitcher fallbackName={workspaceName} />
          </div>
```

And inside the `DashboardShell` component body (next to the existing session-redirect effect), add the two belt effects:

```tsx
  // Stale-tab belts (v1.2 multi-workspace): (1) record which workspace this
  // tab believes is active — apiFetch echoes it as X-Chaty-Workspace and the
  // server 409s if another tab switched underneath us; (2) when another tab
  // announces a switch, reload — this tab's whole render is tenant-stale.
  const activeTenantId = tenantQuery.data?.tenant.id ?? null;
  React.useEffect(() => {
    setAssertedWorkspace(activeTenantId);
    return () => setAssertedWorkspace(null);
  }, [activeTenantId]);

  React.useEffect(
    () => onWorkspaceChange(() => window.location.reload()),
    [],
  );
```

(Place them AFTER the `tenantQuery` declaration — they read `tenantQuery.data`. Hooks must stay above the early returns (`if (isPending) …`), same as the existing effects.)

- [ ] **Step 5: Typecheck + web suite**

Run:
```bash
pnpm --filter @chaty/web typecheck
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test
```
Expected: clean; 318 tests pass.

- [ ] **Step 6: Manual smoke in the browser — chaty_test ONLY, NEVER the box default env**

The box `.env` is the LIVE prod DB with live LiteLLM: a bare `pnpm dev` "New workspace" click would write a real tenant + membership into prod and `ensureTenantKey` would mint a real spend-tracked LiteLLM virtual key. Boot the dev server against `chaty_test` with mock providers instead (shell env wins over the `.env` loaders); prod `next start` owns :3000 on this box, so use :3100:

```bash
# chaty_test must already carry migration 0013 — any `pnpm test:isolation` run from Tasks 1-6 did that.
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_ADMIN="$(grep '^DATABASE_URL_ADMIN=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
MODEL_PROVIDER=mock ALLOW_MOCK_MODEL=1 EMBEDDINGS_PROVIDER=fake ALLOW_FAKE_EMBEDDINGS=1 \
SENTRY_DSN= PORT=3100 BETTER_AUTH_URL=http://localhost:3100 \
pnpm dev
```

(NOT while the isolation http suite is running — Next dev lockfile.) Sign up a throwaway account on `http://localhost:3100` and verify: switcher shows the workspace name with the chevron; "New workspace" dialog creates one and lands on /onboarding; switching back shows the first workspace's data (products list differs); a workspace with a ~100-char name ellipsizes in the topbar instead of overflowing past the theme toggle (check desktop and a ~375px viewport); with two tabs open, switching in one reloads the other into the new workspace. Under `MODEL_PROVIDER=mock`, `ensureTenantKey` returns null instantly — no LiteLLM key is minted. Stop the dev server afterwards; leftover rows live only in `chaty_test`, which the isolation suite owns and reseeds.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/lib/workspaces.ts apps/web/src/lib/api.ts apps/web/src/components/dashboard/workspace-switcher.tsx apps/web/src/components/dashboard/shell.tsx apps/web/src/components/ui/dropdown-menu.tsx apps/web/src/components/onboarding/onboarding-gate.tsx
git commit -m "feat(web): workspace switcher in dashboard topbar + create-workspace dialog + stale-tab belts

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 8: Spec amendment + full verification sweep

**Files:**
- Modify: `docs/SPEC.md` (§12 — the section that scopes multi-workspace out of v1)
- Modify: `CLAUDE.md` (only if it states one-workspace-per-user anywhere — grep first; likely no change)

**Interfaces:** none — documentation + verification.

- [ ] **Step 1: Amend the spec**

Find the §12 line that scopes out multi-workspace (`grep -n "multi-workspace\|one tenant per user" docs/SPEC.md`). Append a v1.2 amendment block right after it (match the style of existing v1.1 amendment notes in the file):

```markdown
> **v1.2 amendment (2026-07-13) — multi-workspace.** One account may hold
> memberships in up to 10 tenants (`MAX_WORKSPACES_PER_USER`). The active
> workspace is the `chaty_active_ws` HttpOnly cookie, honored ONLY after
> `resolveMembershipForUser` re-verifies it against the session user's own
> memberships under the target tenant's RLS context (forged/stale → silent
> fallback to the first-created membership; foreign reads as nonexistent).
> `POST /api/admin/bootstrap` remains first-workspace-only; additional
> workspaces via `POST /api/admin/workspaces` (same §10 anti-abuse gate).
> Each workspace keeps fully separate data, credits, plan, and billing —
> there is no cross-workspace billing aggregation in v1.2. The pre-v1.2
> unique index on tenant_members(user_id) is replaced by a per-user advisory
> lock + in-transaction membership count (asserted READ COMMITTED) as the
> provisioning race backstop. Stale-tab belt: requests may echo the tab's
> believed-active workspace via `X-Chaty-Workspace`; a mismatch with the
> resolved tenant is a 409 `workspace_changed`, and switches broadcast a
> cross-tab reload.
```

- [ ] **Step 2: Full verification sweep**

Run, in order (the `DATABASE_URL` override is MANDATORY on the core/web suites — see Global Constraints):

```bash
pnpm --filter @chaty/db typecheck && pnpm --filter @chaty/core typecheck && pnpm --filter @chaty/web typecheck && pnpm --filter @chaty/isolation-tests typecheck
TEST_DB_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')"
DATABASE_URL="$TEST_DB_URL" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 pnpm --filter @chaty/core test
DATABASE_URL="$TEST_DB_URL" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 pnpm --filter @chaty/web test
pnpm test:isolation
pnpm --filter @chaty/web build
```

Expected: all green (core 509, web 318, isolation 401 + the new multi-workspace + http-workspaces tests), production build succeeds. The build matters: it proves the new routes compile under Next 16's in-build type-check.

- [ ] **Step 3: Commit**

```bash
git add docs/SPEC.md
git commit -m "docs(spec): v1.2 amendment — multi-workspace model, cap, cookie contract

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

- [ ] **Step 4: Report deploy prerequisites (do NOT deploy)**

Final message must state: prod rollout = `pnpm --filter @chaty/web build` FIRST, then `pnpm db:migrate` (runs 0013 against prod with `DATABASE_URL_ADMIN`), then `systemctl restart chaty-web` — user-approved, back-to-back (build-before-migrate minimizes the window where the OLD bootstrap code runs with neither the unique index nor the advisory lock). Migration 0013 swaps `tenant_members_user_idx` UNIQUE → plain (brief lock on tenant_members — fine at current scale) and is **forward-only in practice**: once any account holds a second membership, the unique index cannot be re-created. Rollback stance: if a post-deploy problem forces a revert, roll back ONLY the web build — old code tolerates multiple memberships (it picks the first) — and never roll back the schema. After rollout, verify nothing double-provisioned in the migrate→restart window: `SELECT user_id, count(*) FROM tenant_members GROUP BY user_id HAVING count(*) > 1;` (expected: only rows created intentionally via the new workspaces endpoint).
