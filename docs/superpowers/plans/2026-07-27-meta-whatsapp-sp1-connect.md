# Meta/WhatsApp SP1 — Per-tenant Connect (Embedded Signup) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give merchant tenants a production connect flow for Meta (Messenger + Instagram) and WhatsApp via Meta **Embedded Signup**, so the already-built (dormant) channel adapters actually receive and answer messages.

**Architecture:** The admin panel launches Meta's JS SDK; it returns a short-lived `code` (+ WhatsApp `waba_id`/`phone_number_id`). A new authenticated, tenant-scoped route exchanges the code **server-side** (app secret), acquires long-lived per-endpoint tokens, calls `subscribed_apps` on each Page/WABA (without which no webhooks ever arrive), and writes **one encrypted `channel_connections` row per messaging endpoint**. All Graph HTTP is behind an injectable `MetaGraphClient` so every unit test uses a mock. A pg-boss job refreshes tokens that actually expire; Graph error 190 flips a row to `needs_reauth`.

**Tech Stack:** Postgres 18 + Drizzle 0.45 (hand-written SQL migrations in `packages/db/drizzle/`); TypeScript 5.9.3; Vitest 4; Next 16 App Router (`apps/web`); pg-boss 12 (`apps/worker`); Meta Graph API (behind `MetaGraphClient`).

**Spec:** `docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md`

## Global Constraints

*Every task's requirements implicitly include this section.*

- **Tenant isolation (SPEC §3):** all `channel_connections` reads/writes go through `withTenant(tenantId, fn)` (RLS app role) with belt-and-suspenders `tenant_id` predicates. The token-refresh sweep uses the BYPASSRLS ops role ONLY to discover due rows (id+tenant), then `withTenant(tenant)` to update each. No new tenant tables (only columns on `channel_connections`, which already has ENABLE+FORCE RLS) → no new `FORCE ROW LEVEL SECURITY` clause.
- **Credentials are encrypted at rest** with the existing AES-256-GCM `encryptCredential` / `decryptCredential` (`packages/core/src/crypto/credential.ts:128/165`). Never store or log a plaintext token; reuse the secret-free logger.
- **`subscribed_apps` is mandatory** at connect (Page for messenger/IG; WABA for whatsapp); **disconnect unsubscribes** then sets `status='disabled'`.
- **Status vocabulary** (`text`, no DB enum; see C9 for the authoritative reconciliation): `active | pending_review | needs_reauth | disabled | failed` — `pending_review` is the pre-existing legacy manual-paste marker; SP1 never writes a bare `pending`. `maxChannels` counts `active`+`pending_review`+`needs_reauth`; **excludes `disabled`+`failed`** (fixing the current lockout bug where `countChannels` counts everything).
- **One row per messaging endpoint:** a connected Page → up to two rows: `messenger` (`external_ref` = page_id) and `instagram` (`external_ref` = linked IG business account id), **both sharing the page access token**; WhatsApp → one `whatsapp` row (`external_ref` = phone_number_id).
- **All Meta Graph HTTP is behind the injectable `MetaGraphClient`.** Unit tests use `MockMetaGraphClient` — **no test hits the network**. The `HttpMetaGraphClient` uses the standard Graph endpoints (spec §10); where a response field name is genuinely uncertain, use the documented standard name + a `// verify vs Graph <version> at build` comment. **This is the ONLY spot allowed a build-time verification** — everything else is exact.
- **No dependency changes:** do NOT run `pnpm add/install/dlx` or edit any `package.json`. All libs present.
- **Migrations** are hand-written SQL in `packages/db/drizzle/NNNN_*.sql` with `--> statement-breakpoint` + a `meta/_journal.json` entry; new columns also declared in `packages/db/src/schema.ts`.
- **Run all package tests against `chaty_test`** (never prod), with the exact env prefix in each task. `pnpm --filter <pkg> typecheck` green before each commit. TDD + one commit per task.
- **Founder / Meta-app inputs (env; from the app the founder creates — Dev mode suffices to build/test):** `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID`, `META_WHATSAPP_CONFIG_ID`, `META_GRAPH_VERSION`. The client-side SDK popup is validated manually in Dev mode against the founder's own test Page/IG/number; **everything else in this plan is unit-testable with the mock.**

## SHARED CONTRACT v2 (AUTHORITATIVE — overrides any task body that disagrees)

*Added 2026-07-27 after an adversarial pre-flight review found 19 blocking seam defects. Where a task body contradicts this section, **this section wins** — conform the task to it.*

**C1. Graph client module.** ONE file: `packages/core/src/channels/meta-graph.ts`, exporting `MetaGraphClient` (interface), `HttpMetaGraphClient`, `MetaGraphError` (carries `.code: number | null`), and `MockMetaGraphClient`. Core-internal imports use `"./meta-graph"` (or `"../meta-graph"` from a subdir); `apps/web`/`apps/worker` import from `"@chaty/core"`. Task 3 also adds a **targeted named re-export** block (`export { HttpMetaGraphClient, MetaGraphError, MockMetaGraphClient, type MetaGraphClient, ... } from "./meta-graph";`) to `packages/core/src/channels/index.ts` — a bare `export * from "./meta-graph"` is NOT used because `messenger/meta.ts` already exports its own, different `MetaGraphClient` re-exported into the same barrel, and two same-named star-exports there is a verified `TS2308` compile error; the named form resolves unambiguously with no rename. **No file named `meta-graph-client.ts` exists.**

**C2. `MockMetaGraphClient`** is a class exported from the same file, constructed as `new MockMetaGraphClient(overrides?)` where `overrides` is a `Partial<MetaGraphClient>` plus optional `failOn?: { method: keyof MetaGraphClient; error: MetaGraphError }`. It records calls in a public `calls: Array<{ method: string; args: unknown[] }>` so tests assert invocation. Every task's tests use exactly this shape.

**C3. Credential field names are FIXED by the already-built adapters — do not invent new ones.** `upsertChannelConnection` encrypts exactly:
- `messenger` → `{ pageId, pageAccessToken }`
- `instagram` → `{ pageId, pageAccessToken, igId }`
- `whatsapp` → `{ accessToken, phoneNumberId }`

(verified: `packages/core/src/channels/messenger/meta.ts:128-141`, `packages/core/src/channels/whatsapp/adapter.ts:48-54,122-125`, and the legacy path in `apps/web/src/app/api/admin/channels/_lib.ts:240-253`). **There is no generic `token` field.** Any read of `creds.token` is a bug — decrypt and read the platform-exact field.

**C4. The endpoint row type** produced by the completions and consumed by the route:
```ts
export interface ConnectedEndpoint {
  platform: "messenger" | "instagram" | "whatsapp";
  externalRef: string;                   // page_id | ig business account id | phone_number_id
  credentials: Record<string, unknown>;  // EXACTLY the C3 shape for that platform
  expiresAt: Date | null;                // see C6
  metadata: Record<string, unknown>;     // { name?, wabaId?, igId?, subscribedAt, error? }
  status: "active" | "failed";           // per-endpoint outcome (see C7)
}
```
`completeMetaConnect` returns `ConnectedEndpoint[]`; `completeWhatsAppConnect` returns a single `ConnectedEndpoint`. This one type covers Meta **and** WhatsApp — no separate narrower type.

**C5. Core helper signatures** (`packages/core/src/channels/connections.ts`):
```ts
upsertChannelConnection(tenantId: string, endpoint: ConnectedEndpoint): Promise<string>  // returns the row id
disconnectChannelConnection(tenantId: string, connectionId: string): Promise<boolean>
activeConnectionCount(tenantId: string): Promise<number>
markNeedsReauth(tenantId: string, connectionId: string): Promise<void>
```
`upsertChannelConnection` returns the **id as a bare string** (callers write `const id = await upsertChannelConnection(...)`, never `saved.id`). It must be **atomic**: a single `insert ... onConflictDoUpdate` targeting the partial unique index `(tenant_id, platform, external_ref) where external_ref is not null`, so two concurrent connects cannot duplicate.

**C6. Token expiry — set `expiresAt` ONLY from an `expires_in` Meta returned for THAT stored token.** A Page access token derived from a long-lived user token does **not** carry its own expiry and cannot be refreshed with `grant_type=fb_exchange_token`; WhatsApp business/system-user tokens are likewise non-expiring. **Therefore `messenger`, `instagram`, and `whatsapp` rows are written with `expiresAt: null`.** Never inherit the user token's expiry onto a Page/IG/WhatsApp row. The refresh sweep consequently no-ops for them by design — that is correct, not a bug. The real lifecycle mechanism is C8 (`needs_reauth` → merchant reconnects).

**C7. Per-endpoint failure isolation.** In `completeMetaConnect`, each Page is processed inside its own `try/catch`: on failure push a `ConnectedEndpoint` with `status:"failed"` and `metadata.error = <short, secret-free reason>` and **continue to the next Page** — one Page's Graph failure must never discard another Page's successful connection. The route persists each row with its own status. A test must script `MockMetaGraphClient` to fail `subscribePageApp` for exactly one of two Pages and assert the other persists `active` while the failing one persists `failed`.

**C8. `needs_reauth` wiring (this is a real deliverable, not just a helper).** `refreshDueTokens` processes rows in a per-row `try/catch`: on a `MetaGraphError` with `.code === 190` (invalid/expired token) it calls `markNeedsReauth(tenantId, id)`; on any other error it counts the row failed. **One bad row must never abort the sweep.** Result type:
```ts
export interface RefreshDueTokensResult { refreshed: number; needsReauth: number; failed: number }
```
Task 7's worker handler logs exactly these three fields.

**C9. Status vocabulary — reconciled with existing code.** The DB `status` text column carries: `active` | `pending_review` | `needs_reauth` | `disabled` | `failed`. A successful SP1 connect writes **`active`** (the webhook resolver at `packages/core/src/channels/resolve.ts` only accepts `active`). `pending_review` is the pre-existing marker written by the legacy manual-paste path and already rendered by `channels-panel.tsx:44,60` — keep it, do not rename it, and **do not introduce a bare `pending`**. `activeConnectionCount` counts `active + pending_review + needs_reauth` and excludes `disabled + failed`.

**C10. Disconnect is best-effort on Graph, authoritative in the DB.** Decrypt using the C3 field names, attempt `unsubscribePageApp` / `unsubscribeWabaApp`, and **whatever happens, still set `status='disabled'`** — a Graph failure (revoked token, network) must never strand a row as undeletable. Log the Graph failure secret-free.

**C11. API envelope.** `POST /api/admin/channels/meta/connect` responds `201 { items: ChannelConnection[] }`; `channels-api.ts` `connectMeta()` is typed `Promise<{ items: ChannelConnection[] }>`. One shape, both sides.

**C12. `subscribed_apps` requires `subscribed_fields`.** Page subscribe sends `subscribed_fields=messages,messaging_postbacks,messaging_optins,message_deliveries,message_reads`; WABA subscribe sends `subscribed_fields=messages`. Instagram DMs are delivered via the linked **Page** subscription using the **Page** token — no separate IG subscribe call. *(Mark these field lists `// verify vs Graph <META_GRAPH_VERSION> at build` — they are the one sanctioned build-time verification.)*

**C13. Out of scope for SP1 (do not build):** removing/altering the legacy manual-paste connect path (it writes the same C3 shapes, so it stays consistent); wiring `markNeedsReauth` into the live *send* paths (that is SP4 robustness). Note both in the plan's scope note rather than half-doing them.

---

## Task dependency order

`Task 1 (migration)` → `Task 2 (connections helpers)` → `Task 3 (MetaGraphClient + mock)` → `Task 4 (meta-connect)` + `Task 5 (whatsapp signup)` → `Task 6 (token-refresh)` → `Task 7 (worker job)` → `Task 8 (connect route + maxChannels fix)` → `Task 9 (disconnect unsubscribe + admin UI)`. Recommended: **1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9**.

## Scope note

This is **SP1 of the 5-sub-project Meta/WhatsApp program**. Out of scope here (own specs/plans): SP2 Data-Deletion/deauthorize callbacks (required to flip the app *Live*), SP3 human handoff (Telegram bridge), SP4 send robustness/media/dropped message types, SP5 WhatsApp 24h-window/templates/opt-out/proactive. The inbound webhook→dispatch path already works once a connection exists — SP1 does not touch it.

Two more things are **deliberately NOT in SP1** (C13): removing/altering the legacy manual-paste connect path (`connectChannelSchema`/`upsertDormantChannel` in `apps/web/src/app/api/admin/channels/_lib.ts`) — it already writes the same platform-exact credential shapes (C3) as the Embedded-Signup flow, so the two paths stay consistent and it is left reachable; and wiring `markNeedsReauth` into the live **send** paths (`MetaChannelAdapter.sendMessage` / `WhatsAppChannelAdapter` calling it on a Graph 190 during an actual customer send) — that is SP4 robustness. SP1's `needs_reauth` signal comes only from the token-refresh sweep (Task 6/C8); a send-time 190 is not yet wired to it.

---

### Task 1: Migration — `channel_connections.expires_at` + `channel_connections.metadata`
**Files:**
- Create `packages/db/drizzle/0020_channel_connection_lifecycle.sql`
- Modify `packages/db/drizzle/meta/_journal.json` (lines 138–146: append idx-20 entry to `entries[]`)
- Modify `packages/db/src/schema.ts` (lines 1630–1658: `channelConnections` table block)
- Test: Create `packages/db/src/channel-connection-lifecycle.test.ts`

**Interfaces:** Consumes: none (foundational — first task of SP1). Produces: `channelConnections.expiresAt: timestamp("expires_at", { withTimezone: true })` (nullable) and `channelConnections.metadata: jsonb("metadata").notNull().default(sql\`'{}'::jsonb\`)` — Drizzle column defs in `packages/db/src/schema.ts` that Task 2 (`packages/core/src/channels/connections.ts` `upsertChannelConnection`) writes `expiresAt`/`metadata` through.

- [ ] **Step 1: Write the failing test**

  Create `packages/db/src/channel-connection-lifecycle.test.ts`:

  ```ts
  /**
   * channel_connections lifecycle columns (migration 0020, SP1 Meta/WhatsApp
   * connect design §5) — expires_at (nullable per-endpoint token expiry) +
   * metadata (jsonb, default '{}', asset display name / waba_id / linked ig id /
   * subscribed_at). DB-backed: apply migrations to chaty_test FIRST (see the
   * migrate command below), then this suite asserts against the live
   * information_schema. No tenant GUC needed — this is DDL shape, not tenant
   * data (mirrors src/romanize.test.ts's pattern for the same reason).
   */
  import { sql } from "drizzle-orm";
  import { afterAll, describe, expect, it } from "vitest";
  import { closePools, getAppDb } from "./index";

  const db = getAppDb();

  interface ColumnRow {
    data_type: string;
    is_nullable: "YES" | "NO";
    column_default: string | null;
  }

  async function columnInfo(column: string): Promise<ColumnRow | undefined> {
    const res = await db.execute<ColumnRow>(sql`
      SELECT data_type, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_name = 'channel_connections' AND column_name = ${column}
    `);
    return res.rows[0];
  }

  afterAll(async () => {
    await closePools();
  });

  describe("channel_connections lifecycle columns (migration 0020)", () => {
    it("expires_at is a nullable timestamptz with no default", async () => {
      const col = await columnInfo("expires_at");
      expect(col).toBeDefined();
      expect(col!.data_type).toBe("timestamp with time zone");
      expect(col!.is_nullable).toBe("YES");
      expect(col!.column_default).toBeNull();
    });

    it("metadata is a NOT NULL jsonb column defaulting to '{}'", async () => {
      const col = await columnInfo("metadata");
      expect(col).toBeDefined();
      expect(col!.data_type).toBe("jsonb");
      expect(col!.is_nullable).toBe("NO");
      expect(col!.column_default).toBe("'{}'::jsonb");
    });
  });
  ```

- [ ] **Step 2: Run it, expect FAIL**

  ```bash
  DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/db test channel-connection-lifecycle.test.ts
  ```

  Expected: FAIL — `chaty_test` is still on migration 0019, so `channel_connections` has no `expires_at`/`metadata` columns, `columnInfo` returns `undefined`, and the first assertion in each test throws:
  ```
  FAIL  src/channel-connection-lifecycle.test.ts > channel_connections lifecycle columns (migration 0020) > expires_at is a nullable timestamptz with no default
  AssertionError: expected undefined to be defined
  FAIL  src/channel-connection-lifecycle.test.ts > channel_connections lifecycle columns (migration 0020) > metadata is a NOT NULL jsonb column defaulting to '{}'
  AssertionError: expected undefined to be defined
  Test Files  1 failed (1)
       Tests  2 failed (2)
  ```

- [ ] **Step 3: Implement**

  Create `packages/db/drizzle/0020_channel_connection_lifecycle.sql`:

  ```sql
  -- SP1 Meta/WhatsApp connect design §5 — channel_connections lifecycle columns.
  -- expires_at: nullable per-endpoint token expiry. FB long-lived user tokens
  -- expire (~60d, refreshable); derived Page tokens and WhatsApp Embedded-Signup
  -- tokens are typically non-expiring and leave this NULL. The refresh job
  -- (packages/core/src/channels/token-refresh.ts) only acts on rows where
  -- expires_at is non-null and near.
  -- metadata: asset display name, waba_id, linked ig business account id,
  -- subscribed_at, page name — schemaless per platform, jsonb NOT NULL default
  -- '{}' so every existing row (and every future insert) has a well-formed value.
  -- status stays `text` (no DB enum): the app now writes
  -- active | pending_review | needs_reauth | disabled | failed (pending_review
  -- is the pre-existing legacy-manual-paste marker, kept as-is — SP1 never
  -- writes a bare 'pending'); existing rows keep their current 'active' value
  -- untouched — no backfill needed.
  -- No RLS changes: channel_connections already has ENABLE+FORCE ROW LEVEL
  -- SECURITY (0000/0001) — this migration only adds columns.
  ALTER TABLE "channel_connections" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
  ALTER TABLE "channel_connections" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;
  ```

  Edit `packages/db/drizzle/meta/_journal.json` — append the idx-20 entry after the idx-19 entry (lines 138–146):

  ```json
    {
      "idx": 19,
      "version": "7",
      "when": 1784200000000,
      "tag": "0019_search_latin_romanize",
      "breakpoints": true
    },
    {
      "idx": 20,
      "version": "7",
      "when": 1785000000000,
      "tag": "0020_channel_connection_lifecycle",
      "breakpoints": true
    }
  ]
  }
  ```

  Edit `packages/db/src/schema.ts` (lines 1630–1658) — add `expiresAt` + `metadata` to the `channelConnections` block, and update the `status` doc-comment to the SP1 vocabulary:

  ```ts
  export const channelConnections = pgTable(
    "channel_connections",
    {
      id: uuid("id").primaryKey().defaultRandom(),
      tenantId: uuid("tenant_id")
        .notNull()
        .references(() => tenants.id, { onDelete: "cascade" }),
      /** telegram | whatsapp | messenger | instagram */
      platform: text("platform").notNull(),
      /** ENCRYPTED (§14.6): AES-256-GCM ciphertext blob from encryptCredential — never plaintext */
      credentials: jsonb("credentials").$type<string>().notNull(),
      /** platform public handle: bot username | phone_number_id | page_id (NULL until known) */
      externalRef: text("external_ref"),
      /** active | pending_review | needs_reauth | disabled | failed */
      status: text("status").notNull().default("active"),
      /** null = non-expiring token (WhatsApp / derived Page tokens); set when Meta returns expires_in. Read by the token-refresh job. */
      expiresAt: timestamp("expires_at", { withTimezone: true }),
      /** asset display name, waba_id, linked ig business account id, subscribed_at, page name — per-platform, schemaless */
      metadata: jsonb("metadata").notNull().default(sql`'{}'::jsonb`),
      createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    },
    (t) => [
      index("channel_connections_tenant_idx").on(t.tenantId),
      // One bot/number/page per (tenant, platform). Partial — a mid-setup
      // connection with a NULL external_ref does not collide.
      uniqueIndex("channel_connections_ref_idx")
        .on(t.tenantId, t.platform, t.externalRef)
        .where(sql`external_ref is not null`),
      tenantIsolation(),
    ],
  );
  ```

  Apply the migration to `chaty_test` (uses `DATABASE_URL_TEST`, already `.../chaty_test` in `/var/chaty/.env` — no override needed):

  ```bash
  pnpm --filter @chaty/db migrate -- --test
  ```

- [ ] **Step 4: Run it, expect PASS**

  ```bash
  DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/db test channel-connection-lifecycle.test.ts
  ```

  Expected: `Test Files  1 passed (1)` / `Tests  2 passed (2)`.

- [ ] **Step 5: Typecheck + commit**

  ```bash
  pnpm --filter @chaty/db typecheck
  git add packages/db/drizzle/0020_channel_connection_lifecycle.sql packages/db/drizzle/meta/_journal.json packages/db/src/schema.ts packages/db/src/channel-connection-lifecycle.test.ts
  git commit -m "feat(db): add channel_connections.expires_at + metadata (SP1 connect lifecycle)"
  ```

---

### Task 2: Core `channel_connections` upsert/disconnect/active-count/needs-reauth helpers
**Files:**
- Create: `packages/core/src/channels/connections.ts`
- Create: `packages/core/src/channels/connections.test.ts`
- Modify: `packages/core/src/channels/index.ts:28-30` (insert a new named-export block for `./connections` immediately after the existing `./store` export block, before the `// Concrete customer-channel adapters` comment)

**Interfaces:**
Consumes —
- `@chaty/db`: `channelConnections` (pgTable; columns `id,tenantId,platform,credentials,externalRef,status,createdAt` + Task 1's `expiresAt: Date|null`, `metadata: Record<string,unknown>` added by migration `0020_channel_connection_lifecycle`), `withTenant<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T>`, `tenants`, `getAppDb()`, `closePools()`.
- `../crypto/credential`: `encryptCredential(plaintext: unknown, opts?): string`, `decryptCredential<T>(blob: string, opts?): T` (packages/core/src/crypto/credential.ts:128/:165).
- `../products/operators`: `drizzleOperators(): Operators` (`and`, `eq`, `inArray`, `sql`).
- `./types`: `type ChannelPlatform = "telegram"|"whatsapp"|"messenger"|"instagram"`.
- `./messenger/meta`: `metaChannelCredentialsSchema` (zod, `{pageId, pageAccessToken, igId?}`) + `type MetaChannelCredentials` (messenger/meta.ts:138).
- `./whatsapp/adapter`: `whatsappCredentialsSchema` (zod, `{accessToken, phoneNumberId}`) + `type WhatsAppCredentials` (whatsapp/adapter.ts:52).

Produces (later tasks — meta-connect.ts/whatsapp/signup.ts Task 4/5, token-refresh.ts Task 6, the web route Task 8, disconnect Task 9 — import these VERBATIM from `@chaty/core`; this is the SHARED CONTRACT v2 `ConnectedEndpoint`/C5 shape, authoritative over anything a later task's own draft assumes) —
- `type MetaWhatsAppPlatform = Extract<ChannelPlatform, "whatsapp"|"messenger"|"instagram">`
- `type ChannelConnectionStatus = "active"|"pending_review"|"needs_reauth"|"disabled"|"failed"` (the DB column's full vocabulary — `pending_review` is the pre-existing legacy manual-paste marker, never a bare `"pending"`)
- `ACTIVE_CHANNEL_STATUSES: readonly ChannelConnectionStatus[]` (= `["active","pending_review","needs_reauth"]`)
- `interface ConnectedEndpoint { platform: MetaWhatsAppPlatform; externalRef: string; credentials: Record<string,unknown>; expiresAt: Date | null; metadata: Record<string,unknown>; status: "active" | "failed" }` — `credentials` must ALREADY be shaped exactly per C3 (`{pageId, pageAccessToken}` / `{pageId, pageAccessToken, igId}` / `{accessToken, phoneNumberId}`) by the caller (the Task 4/5 completion functions); `upsertChannelConnection` validates that shape with the existing adapter zod schemas and throws — writing nothing — if it's wrong. `expiresAt` is always explicitly `Date` or `null` (never omitted — C6: Meta/WhatsApp connect rows are always `null`, non-expiring by design).
- `upsertChannelConnection(tenantId: string, endpoint: ConnectedEndpoint): Promise<string>` — returns the bare row id string (never `{id}`); **atomic**: a single `insert ... onConflictDoUpdate` targeting the partial unique index `channel_connections_ref_idx` (`tenant_id, platform, external_ref` where `external_ref is not null`), so two concurrent connects for the same endpoint cannot race into a duplicate-row error.
- `disconnectChannelConnection(tenantId: string, id: string): Promise<boolean>` (named to not collide with the web-layer's own `disconnectChannel` in `apps/web/src/app/api/admin/channels/_lib.ts`, a different function Task 9 owns)
- `activeConnectionCount(tenantId: string): Promise<number>`
- `markNeedsReauth(tenantId: string, id: string): Promise<void>` — a no-op (not an error) when `id` is missing/foreign for this tenant

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/src/channels/connections.test.ts
/**
 * upsertChannelConnection / disconnectChannelConnection / activeConnectionCount /
 * markNeedsReauth — DB-backed (SP1, SPEC §11.1/§14.6, SHARED CONTRACT v2 C4/C5).
 * Same posture as the sibling telegram/connect.test.ts: a throwaway tenant per
 * test (tenants FK cascade cleanup), real Postgres (chaty_test), nothing
 * mocked — these helpers have no live-HTTP surface of their own (that's
 * meta-connect.ts / whatsapp/signup.ts, tested separately against a mock
 * MetaGraphClient). `upsertChannelConnection` takes a `ConnectedEndpoint`
 * whose `credentials` field is ALREADY shaped per-platform (C3) by the
 * caller — this module only validates + encrypts it, it does not build it
 * from a bare token anymore.
 */
import { randomUUID } from "node:crypto";
import { channelConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { afterAll, describe, expect, it } from "vitest";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import type { MetaChannelCredentials } from "./messenger/meta";
import type { WhatsAppCredentials } from "./whatsapp/adapter";
import {
  ACTIVE_CHANNEL_STATUSES,
  activeConnectionCount,
  disconnectChannelConnection,
  markNeedsReauth,
  upsertChannelConnection,
} from "./connections";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Connections Test",
      slug: `chan-conn-${suffix}`,
      publicKey: `pk_test_conn_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function readConnection(tenantId: string, connectionId: string) {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx.select().from(channelConnections).where(eq(channelConnections.id, connectionId)).limit(1);
    return rows[0] ?? null;
  });
}

/** Seed a row with an arbitrary DB status (pending_review/disabled/failed) that
 * upsertChannelConnection itself can never write (its ConnectedEndpoint.status
 * is narrowed to "active"|"failed") — mirrors how the legacy manual-paste path
 * and markNeedsReauth/disconnectChannelConnection produce those statuses. */
async function seedRawConnection(
  tenantId: string,
  platform: string,
  externalRef: string,
  status: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.insert(channelConnections).values({
      tenantId,
      platform,
      credentials: encryptCredential({ seed: true }),
      externalRef,
      status,
    });
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("upsertChannelConnection", () => {
  it("stores a whatsapp row with platform-shaped encrypted credentials, metadata, and expiry; read-back decrypts", async () => {
    const tenantId = await makeTenant();
    const expiresAt = new Date("2026-09-01T00:00:00Z");

    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "1234567890",
      credentials: { accessToken: "wa-system-user-token", phoneNumberId: "1234567890" },
      expiresAt,
      metadata: { wabaId: "waba-1", displayName: "Acme Support" },
      status: "active",
    });

    const row = await readConnection(tenantId, id);
    expect(row).not.toBeNull();
    expect(row!.platform).toBe("whatsapp");
    expect(row!.externalRef).toBe("1234567890");
    expect(row!.status).toBe("active");
    expect(row!.metadata).toEqual({ wabaId: "waba-1", displayName: "Acme Support" });
    expect(row!.expiresAt).toBeInstanceOf(Date);
    expect((row!.expiresAt as Date).toISOString()).toBe(expiresAt.toISOString());

    // ciphertext at rest, never the plaintext token …
    expect(typeof row!.credentials).toBe("string");
    expect(row!.credentials).not.toContain("wa-system-user-token");
    // … and decrypts to the shape whatsapp/adapter.ts's whatsappCredentialsSchema expects.
    const creds = decryptCredential<WhatsAppCredentials>(row!.credentials);
    expect(creds.accessToken).toBe("wa-system-user-token");
    expect(creds.phoneNumberId).toBe("1234567890");
  });

  it("stores a messenger row shaped for metaChannelCredentialsSchema (pageId, pageAccessToken)", async () => {
    const tenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "page-42",
      credentials: { pageId: "page-42", pageAccessToken: "page-access-token" },
      expiresAt: null,
      metadata: { pageName: "Acme Shop" },
      status: "active",
    });
    const row = await readConnection(tenantId, id);
    expect(row!.expiresAt).toBeNull(); // explicit null in -> null out (C6: non-expiring Page token)
    const creds = decryptCredential<MetaChannelCredentials>(row!.credentials);
    expect(creds.pageId).toBe("page-42");
    expect(creds.pageAccessToken).toBe("page-access-token");
    expect(creds.igId).toBeUndefined();
  });

  it("stores an instagram row carrying the linked pageId in credentials, keyed by igId", async () => {
    const tenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "ig-99",
      credentials: { pageId: "page-42", pageAccessToken: "page-access-token", igId: "ig-99" },
      expiresAt: null,
      metadata: { pageId: "page-42", pageName: "Acme Shop" },
      status: "active",
    });
    const row = await readConnection(tenantId, id);
    const creds = decryptCredential<MetaChannelCredentials>(row!.credentials);
    expect(creds.pageId).toBe("page-42");
    expect(creds.pageAccessToken).toBe("page-access-token");
    expect(creds.igId).toBe("ig-99");
  });

  it("throws and writes nothing when an instagram endpoint's credentials are missing pageId", async () => {
    const tenantId = await makeTenant();
    await expect(
      upsertChannelConnection(tenantId, {
        platform: "instagram",
        externalRef: "ig-100",
        credentials: { pageAccessToken: "page-access-token", igId: "ig-100" }, // pageId omitted
        expiresAt: null,
        metadata: {},
        status: "active",
      }),
    ).rejects.toThrow(/pageId/);

    const rows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      return tx.select().from(channelConnections).where(eq(channelConnections.tenantId, tenantId));
    });
    expect(rows).toHaveLength(0);
  });

  it("reconnecting the same (tenant, platform, external_ref) rotates fields in place via onConflictDoUpdate, not a new row", async () => {
    const tenantId = await makeTenant();
    const first = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "5551234",
      credentials: { accessToken: "old-token", phoneNumberId: "5551234" },
      expiresAt: null,
      metadata: { wabaId: "waba-a" },
      status: "active",
    });
    const second = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "5551234",
      credentials: { accessToken: "new-token", phoneNumberId: "5551234" },
      expiresAt: null,
      metadata: { wabaId: "waba-a", subscribedAt: "2026-07-27T00:00:00Z" },
      status: "active",
    });
    expect(second).toBe(first);

    const rows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      return tx.select().from(channelConnections).where(eq(channelConnections.tenantId, tenantId));
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("active");
    expect(rows[0]!.metadata).toEqual({ wabaId: "waba-a", subscribedAt: "2026-07-27T00:00:00Z" });
    const creds = decryptCredential<WhatsAppCredentials>(rows[0]!.credentials);
    expect(creds.accessToken).toBe("new-token");
  });
});

describe("activeConnectionCount", () => {
  it("counts active + pending_review + needs_reauth, excludes disabled + failed", async () => {
    const tenantId = await makeTenant();
    expect(ACTIVE_CHANNEL_STATUSES).toEqual(["active", "pending_review", "needs_reauth"]);

    const statuses = ["active", "pending_review", "needs_reauth", "disabled", "failed"] as const;
    for (const [i, status] of statuses.entries()) {
      await seedRawConnection(tenantId, "whatsapp", `555000${i}`, status);
    }

    await expect(activeConnectionCount(tenantId)).resolves.toBe(3);
  });
});

describe("markNeedsReauth", () => {
  it("flips status to needs_reauth; is a no-op for a foreign id", async () => {
    const tenantId = await makeTenant();
    const otherTenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "7770001",
      credentials: { accessToken: "token", phoneNumberId: "7770001" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });

    await markNeedsReauth(otherTenantId, id); // void — no throw, no visible effect on tenantId's row
    const untouched = await readConnection(tenantId, id);
    expect(untouched!.status).toBe("active");

    await markNeedsReauth(tenantId, id);
    const flipped = await readConnection(tenantId, id);
    expect(flipped!.status).toBe("needs_reauth");
  });
});

describe("disconnectChannelConnection", () => {
  it("sets status disabled and keeps the row; returns false for a foreign id", async () => {
    const tenantId = await makeTenant();
    const otherTenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "7770002",
      credentials: { accessToken: "token", phoneNumberId: "7770002" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });

    await expect(disconnectChannelConnection(otherTenantId, id)).resolves.toBe(false);
    await expect(disconnectChannelConnection(tenantId, id)).resolves.toBe(true);

    const row = await readConnection(tenantId, id);
    expect(row).not.toBeNull(); // kept, not deleted (history stays attributable)
    expect(row!.status).toBe("disabled");
  });
});

describe("tenant isolation", () => {
  it("activeConnectionCount, markNeedsReauth, and disconnectChannelConnection never see another tenant's rows", async () => {
    const tenantA = await makeTenant();
    const tenantB = await makeTenant();
    const idA = await upsertChannelConnection(tenantA, {
      platform: "whatsapp",
      externalRef: "8880001",
      credentials: { accessToken: "token-a", phoneNumberId: "8880001" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });
    await upsertChannelConnection(tenantB, {
      platform: "whatsapp",
      externalRef: "8880002",
      credentials: { accessToken: "token-b", phoneNumberId: "8880002" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });

    await expect(activeConnectionCount(tenantA)).resolves.toBe(1);
    await expect(activeConnectionCount(tenantB)).resolves.toBe(1);

    await markNeedsReauth(tenantB, idA); // void — cross-tenant call, no effect
    await expect(disconnectChannelConnection(tenantB, idA)).resolves.toBe(false);
    const rowA = await readConnection(tenantA, idA);
    expect(rowA!.status).toBe("active"); // untouched by tenant B's calls
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/connections.test.ts
```
Expected: `connections.ts` does not exist yet, so Vite fails to resolve the import at collection time —
```
FAIL  src/channels/connections.test.ts [ src/channels/connections.test.ts ]
Error: Failed to resolve import "./connections" from "src/channels/connections.test.ts". Does the file exist?

 Test Files  1 failed (1)
      Tests  no tests
```
exit code 1.

- [ ] **Step 3: Implement**

```ts
// packages/core/src/channels/connections.ts
/**
 * Core channel_connections read/write helpers (SPEC §11.1 / §14.6, SP1 —
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §6,
 * SHARED CONTRACT v2 C4/C5).
 *
 * The generic persistence layer the Meta/WhatsApp Embedded-Signup completion
 * functions (packages/core/src/channels/meta-connect.ts, .../whatsapp/signup.ts)
 * write through: one encrypted row per MESSAGING ENDPOINT (a Page yields up to
 * two rows — messenger externalRef=page_id, instagram externalRef=ig business
 * account id, both sharing the Page token; WhatsApp yields one row
 * externalRef=phone_number_id). Every write opens its own withTenant
 * transaction (iron rule 2); a hand-written tenant_id predicate rides along RLS
 * (iron rule 4).
 *
 * §14.6 SECURITY: the CALLER (the Task 4/5 completion functions) builds
 * `ConnectedEndpoint.credentials` ALREADY shaped exactly as the EXISTING send
 * adapters decrypt and validate — metaChannelCredentialsSchema (messenger/meta.ts:
 * {pageId, pageAccessToken, igId?}) for messenger/instagram, whatsappCredentialsSchema
 * (whatsapp/adapter.ts: {accessToken, phoneNumberId}) for whatsapp.
 * upsertChannelConnection's only job on the credentials side is to VALIDATE
 * that shape (`.parse()` — throws, writing nothing, if it's wrong) and encrypt
 * it with encryptCredential (AES-256-GCM). This keeps MetaChannelAdapter.
 * sendMessage / WhatsAppChannelAdapter unchanged: SP1 does not touch the
 * inbound/send path, only how a row gets created (design §4: "webhooks now
 * arrive → resolveChannelConnection routes to the right tenant/row
 * (unchanged)"). An `instagram` endpoint's credentials MUST carry `pageId`
 * (the linked Facebook Page id) — sendMessage itself only reads
 * pageAccessToken, but metaChannelCredentialsSchema still requires the field,
 * and a later disconnect needs the real Page id to unsubscribe the right asset.
 *
 * Telegram is OUT of scope here — it keeps its own dedicated connect flow
 * (telegram/connect.ts: connectTelegramChannel/disconnectTelegramChannel), so
 * this module's platform type is deliberately narrower than ChannelPlatform.
 *
 * Status vocabulary (text column, no DB enum — design §3/§6, C9): active |
 * pending_review | needs_reauth | disabled | failed (`pending_review` is the
 * pre-existing legacy manual-paste marker — this module never writes a bare
 * "pending"). active+pending_review+needs_reauth count toward the tenant's
 * maxChannels plan limit (design §3); disabled+failed do not —
 * activeConnectionCount is that count (the fix for the "counts everything
 * forever" lockout bug the call site, packages/core/src/plans/entitlements.ts
 * countChannels, carries today). A `ConnectedEndpoint` (what a completion
 * function returns and upsertChannelConnection consumes) can only ever be
 * "active" or "failed" — pending_review/needs_reauth/disabled are written by
 * other paths (legacy manual-paste, markNeedsReauth, disconnectChannelConnection).
 *
 * Upsert is a single atomic `insert ... onConflictDoUpdate` (C5) targeting the
 * PARTIAL unique index channel_connections_ref_idx (`tenant_id, platform,
 * external_ref` where `external_ref is not null`) — two concurrent connects
 * for the same endpoint race safely into one row instead of a raw Postgres
 * unique-violation.
 */
import { channelConnections, withTenant } from "@chaty/db";
import { encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { metaChannelCredentialsSchema, type MetaChannelCredentials } from "./messenger/meta";
import type { ChannelPlatform } from "./types";
import { whatsappCredentialsSchema, type WhatsAppCredentials } from "./whatsapp/adapter";

/** SP1's generic upsert only ever writes Meta/WhatsApp endpoints — telegram keeps its own dedicated connect flow. */
export type MetaWhatsAppPlatform = Extract<ChannelPlatform, "whatsapp" | "messenger" | "instagram">;

/** The DB column's full status vocabulary (design §3/§6, C9) — channel_connections.status stays a plain text column. */
export type ChannelConnectionStatus = "active" | "pending_review" | "needs_reauth" | "disabled" | "failed";

/** Statuses that count toward the tenant's maxChannels plan limit (design §3, C9). */
export const ACTIVE_CHANNEL_STATUSES: readonly ChannelConnectionStatus[] = [
  "active",
  "pending_review",
  "needs_reauth",
];

/**
 * One messaging-endpoint row (SHARED CONTRACT v2 C4) — the return type of both
 * completeMetaConnect (Task 4) and completeWhatsAppConnect (Task 5), and the
 * input type of upsertChannelConnection. Covers Meta AND WhatsApp; there is no
 * separate narrower row type anywhere else in SP1.
 */
export interface ConnectedEndpoint {
  platform: MetaWhatsAppPlatform;
  /** The messaging endpoint's stable public handle: phone_number_id | page_id | ig business account id. */
  externalRef: string;
  /**
   * ALREADY shaped exactly per-platform by the caller (C3): `{pageId,
   * pageAccessToken}` (messenger), `{pageId, pageAccessToken, igId}`
   * (instagram), `{accessToken, phoneNumberId}` (whatsapp). Validated here
   * with the same zod schema the send adapters use before it is encrypted.
   */
  credentials: Record<string, unknown>;
  /**
   * Absolute token expiry, or `null` for a non-expiring token. C6: a Page
   * token derived from the long-lived FB user token does not carry its own
   * expiry (and cannot be refreshed with fb_exchange_token); WhatsApp
   * Embedded-Signup tokens are likewise non-expiring here — so every SP1
   * connect row is written with `expiresAt: null`. ALWAYS present (never
   * omitted) so a caller cannot forget it.
   */
  expiresAt: Date | null;
  /**
   * Non-secret metadata (asset display name, waba_id, linked ig id,
   * subscribed_at, page name, and — on a C7 per-endpoint failure — `error`).
   */
  metadata: Record<string, unknown>;
  /** Per-endpoint outcome (C7) — only what a completion function can determine; the DB's broader vocabulary is written elsewhere. */
  status: "active" | "failed";
}

/**
 * Validate `credentials` against the platform's EXISTING adapter zod schema
 * (see module doc) — never writes a row an adapter cannot later parse. Throws
 * when a platform's required field (e.g. an instagram endpoint's `pageId`) is
 * missing.
 */
function validatedCredentials(
  platform: MetaWhatsAppPlatform,
  credentials: Record<string, unknown>,
): WhatsAppCredentials | MetaChannelCredentials {
  switch (platform) {
    case "whatsapp":
      return whatsappCredentialsSchema.parse(credentials);
    case "messenger":
    case "instagram":
      return metaChannelCredentialsSchema.parse(credentials);
    default: {
      const exhaustive: never = platform;
      throw new Error(`upsertChannelConnection: unsupported platform ${String(exhaustive)}`);
    }
  }
}

/**
 * Upsert one channel_connections row by (tenant, platform, external_ref) —
 * ATOMIC (C5): a single insert with onConflictDoUpdate targeting the partial
 * unique index, so reconnecting the same endpoint rotates the encrypted
 * credentials/metadata/status/expiry in place rather than racing into a
 * duplicate-row error. Returns the row id (a bare string — never `{id}`).
 */
export async function upsertChannelConnection(tenantId: string, endpoint: ConnectedEndpoint): Promise<string> {
  const validated = validatedCredentials(endpoint.platform, endpoint.credentials);
  const cipher = encryptCredential(validated);

  return withTenant(tenantId, async (tx) => {
    const { sql } = drizzleOperators();
    const [row] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform: endpoint.platform,
        credentials: cipher,
        externalRef: endpoint.externalRef,
        status: endpoint.status,
        metadata: endpoint.metadata,
        expiresAt: endpoint.expiresAt,
      })
      .onConflictDoUpdate({
        target: [channelConnections.tenantId, channelConnections.platform, channelConnections.externalRef],
        targetWhere: sql`external_ref is not null`,
        set: {
          credentials: cipher,
          status: endpoint.status,
          metadata: endpoint.metadata,
          expiresAt: endpoint.expiresAt,
        },
      })
      .returning({ id: channelConnections.id });
    if (!row) throw new Error("upsertChannelConnection: insert/onConflictDoUpdate returned no row");
    return row.id;
  });
}

/**
 * Disconnect: set status='disabled'. Keeps the row (conversation history stays
 * attributable; a later reconnect re-activates it) — the caller (the SP1 web
 * route) unsubscribes on the Graph side FIRST, then calls this. Returns false
 * when the id is missing/foreign for this tenant (→ uniform 404), never
 * throws on a not-found id. Named `disconnectChannelConnection` (not
 * `disconnectChannel`) so it does not collide in spirit with the web-layer's
 * own `disconnectChannel` in apps/web/src/app/api/admin/channels/_lib.ts —
 * that Task-9-owned function reimplements this same update inline and does
 * NOT call this helper (it has its own Graph-unsubscribe orchestration first).
 */
export async function disconnectChannelConnection(tenantId: string, id: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const updated = await tx
      .update(channelConnections)
      .set({ status: "disabled" satisfies ChannelConnectionStatus })
      .where(and(eq(channelConnections.id, id), eq(channelConnections.tenantId, tenantId)))
      .returning({ id: channelConnections.id });
    return updated.length > 0;
  });
}

/**
 * Count of this tenant's channel_connections rows in an active|pending_review|
 * needs_reauth status — the maxChannels plan-limit counter (design §3, C9): a
 * disconnected/failed row must NOT keep counting against the limit forever.
 */
export async function activeConnectionCount(tenantId: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq, inArray, sql } = drizzleOperators();
    const rows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, tenantId),
          inArray(channelConnections.status, [...ACTIVE_CHANNEL_STATUSES]),
        ),
      );
    return Number(rows[0]?.n ?? 0);
  });
}

/**
 * Flip a connection to `needs_reauth` (Graph error 190 / invalid token, from
 * the token-refresh sweep — Task 6/C8) so the admin panel can surface a
 * Reconnect prompt. A no-op — never throws — when the id is missing/foreign
 * for this tenant (mirrors disconnectChannelConnection's uniform-404 posture,
 * just without a boolean signal since Task 6's sweep never inspects it).
 */
export async function markNeedsReauth(tenantId: string, id: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(channelConnections)
      .set({ status: "needs_reauth" satisfies ChannelConnectionStatus })
      .where(and(eq(channelConnections.id, id), eq(channelConnections.tenantId, tenantId)));
  });
}
```

Edit `packages/core/src/channels/index.ts` — insert immediately after the existing `./store` export block (which currently ends `} from "./store";` right before the `// Concrete customer-channel adapters` comment):

```ts
export {
  channelAnonId,
  getChannelHistory,
  getChannelPendingOrder,
  reserveChannelCredit,
  refundChannelCredit,
  resolveChannelConversation,
  saveChannelAssistantMessage,
  saveChannelUserMessage,
  type ChannelAssistantMessageInput,
  type ChannelConversation,
  type ChannelReserveResult,
} from "./store";
export {
  ACTIVE_CHANNEL_STATUSES,
  activeConnectionCount,
  disconnectChannelConnection,
  markNeedsReauth,
  upsertChannelConnection,
  type ChannelConnectionStatus,
  type ConnectedEndpoint,
  type MetaWhatsAppPlatform,
} from "./connections";

// Concrete customer-channel adapters (phase 3, §11.1). Each self-registers on
```

- [ ] **Step 4: Run it, expect PASS**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/connections.test.ts
```
Expected:
```
 Test Files  1 passed (1)
      Tests  9 passed (9)
```

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/connections.ts packages/core/src/channels/connections.test.ts packages/core/src/channels/index.ts
git commit -m "feat(core): add channel_connections upsert/disconnect/active-count helpers for Meta/WhatsApp connect (SP1)"
```

---

Notes for the orchestrator (not part of the task body, flagging things discovered while drafting):
1. This task assumes Task 1 has already landed `expiresAt`/`metadata` on `channelConnections` in `packages/db/src/schema.ts` and migration `0020_channel_connection_lifecycle` — verified the column set does *not* yet exist on the current schema (`packages/db/src/schema.ts:1630-1658`, confirmed against live `chaty_test` via `psql \d channel_connections`), so Task 1 must run before Task 2's tests can pass.
2. `messenger/meta.ts:158` already exports an interface named `MetaGraphClient` (the send-side Graph client, unrelated to Task 3's connect-flow `MetaGraphClient` port in `meta-graph.ts`), already re-exported into the `@chaty/core` barrel via `channels/index.ts` → `export * from "./messenger/index"`. A bare `export * from "./meta-graph"` alongside that WOULD throw a duplicate-export ambiguity — verified with a standalone `tsc` repro (two same-named interfaces star-exported into one barrel → `TS2308: Module "./a" has already exported a member named 'Foo'`). Task 3 resolves this with a **targeted named re-export** (`export { HttpMetaGraphClient, MetaGraphError, MockMetaGraphClient, type MetaGraphClient, ... } from "./meta-graph";` — same idiom as this task's own `./connections` block above), NOT `export *` — an explicit named export always wins over an ambiguous star-export per the ES module spec (also verified), so `MetaGraphClient` resolves unambiguously to Task 3's connect-flow interface everywhere `@chaty/core` is the import source, with no rename needed.
3. I verified `validatedCredentials`'s design (returning bare `Record<string, unknown>` from a zod-parsed concrete type) fails `tsc --strict` under this repo's `exactOptionalPropertyTypes`/`noUncheckedIndexedAccess` settings — index-signature assignability requires the narrower `WhatsAppCredentials | MetaChannelCredentials` return type used above; confirmed via a standalone `tsc --noEmit` check against the exact `tsconfig.base.json` flags before finalizing. The SAME assignability rule is why Tasks 4/5 build `ConnectedEndpoint.credentials` as a fresh object LITERAL (`{ pageId: ..., pageAccessToken: ... }`), never by returning a `MetaChannelCredentials`/`WhatsAppCredentials`-typed value directly into a `Record<string, unknown>`-typed field — a concrete named interface (no index signature) is not assignable to `Record<string, unknown>`, but a fresh object literal checked against that same target type is (TS's implicit index signature on object literals) — also verified with a standalone `tsc` repro.

---

### Task 3: MetaGraphClient port + HTTP impl (Embedded Signup Graph client + mock)
**Files:**
- Create `packages/core/src/channels/meta-graph.ts`
- Create `packages/core/src/channels/meta-graph.test.ts`
- Modify `packages/core/src/channels/index.ts` (append a targeted named-export block for `./meta-graph`, immediately after Task 2's `./connections` block and before the `// Concrete customer-channel adapters` comment)

**Interfaces:**
Consumes (existing, verified in `packages/core/src/channels/messenger/meta.ts`): `META_GRAPH_BASE` (:45, `"https://graph.facebook.com"`), `metaAppSecret(env?: Record<string,string|undefined>): string | null` (:50-53), `metaGraphVersion(env?: Record<string,string|undefined>): string` (:62-65, validates `vNN.N`, defaults `"v21.0"`, reads env `META_GRAPH_VERSION`) — reused rather than reimplemented.
Produces (from `packages/core/src/channels/meta-graph.ts`, for Task 4 `meta-connect.ts`, Task 5 `whatsapp/signup.ts`, Task 6 `token-refresh.ts`, Task 7 the worker job, Task 8 the web connect route, Task 9 disconnect — ALL import these from `"@chaty/core"` per C1, never a relative path outside `packages/core/src/channels/`): `interface MetaGraphClient` (`exchangeCode`, `getLongLivedToken`, `listManagedPages`, `getPageInstagram`, `subscribePageApp`, `unsubscribePageApp`, `waRegisterPhone`, `subscribeWabaApp`, `unsubscribeWabaApp` — exact contract signatures below), `class HttpMetaGraphClient implements MetaGraphClient`, `class MetaGraphError extends Error { code?; subcode? }` (`.code` is `number | undefined`, checked as `=== 190` by Task 6 — never assumed non-null), `class MockMetaGraphClient implements MetaGraphClient` (C2 shape — see Step 1/3 below), `type MetaFetchLike`, `type MetaGraphMethod`, `interface MetaGraphCallLog`, `DEFAULT_META_GRAPH_TIMEOUT_MS`. **Naming collision (load-bearing, resolved BY this task per C1):** `messenger/meta.ts` already exports a *different*, narrower `MetaGraphClient` (send-only: `sendText`), re-exported into the `@chaty/core` barrel via `channels/index.ts → export * from "./messenger/index"`. A bare `export * from "./meta-graph"` alongside that throws `TS2308` (duplicate ambiguous export — verified). This task instead adds a **targeted named re-export** block (Step 3b below, same idiom Task 2 used for `./connections`) — an explicit named export always wins over an ambiguous star-export, so `MetaGraphClient` resolves unambiguously to THIS file's interface from `@chaty/core` everywhere downstream, no rename needed.

- [ ] **Step 1: Write the failing test**

`packages/core/src/channels/meta-graph.test.ts`:
```ts
/**
 * HttpMetaGraphClient transport tests (SP1 §10, docs/superpowers/specs/
 * 2026-07-27-meta-whatsapp-sp1-connect-design.md) — pure, with an injected
 * fake fetch, no network. Asserts URL/verb/body construction for every Graph
 * call, that a caller-supplied token always rides the Authorization header
 * (never the URL, never logged), and that a Graph error envelope / non-2xx /
 * network failure maps to a thrown MetaGraphError whose message never
 * contains the token. Also exercises MockMetaGraphClient, the recording
 * double later tasks (meta-connect.ts, whatsapp/signup.ts, token-refresh.ts)
 * build their own unit tests against.
 */
import { describe, expect, it } from "vitest";
import { HttpMetaGraphClient, MetaGraphError, MockMetaGraphClient, type MetaFetchLike } from "./meta-graph";

const APP_ID = "1234567890";
const APP_SECRET = "app-secret-shh";
const VERSION = "v21.0";

function fakeFetch(
  handler: (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ) => { status?: number; json: unknown },
) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const impl: MetaFetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    const { status = 200, json } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
  };
  return { impl, calls };
}

function client(fetchImpl: MetaFetchLike) {
  return new HttpMetaGraphClient({ appId: APP_ID, appSecret: APP_SECRET, graphVersion: VERSION, fetchImpl });
}

describe("HttpMetaGraphClient", () => {
  it("exchangeCode GETs /oauth/access_token with client_id/client_secret/code", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { access_token: "USER_TOKEN", token_type: "bearer", expires_in: 5183944 } }));
    const res = await client(impl).exchangeCode("SHORT_CODE");
    expect(res).toEqual({ accessToken: "USER_TOKEN", expiresInSec: 5183944 });
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toContain(`/${VERSION}/oauth/access_token`);
    expect(calls[0]!.url).toContain(`client_id=${APP_ID}`);
    expect(calls[0]!.url).toContain("client_secret=app-secret-shh");
    expect(calls[0]!.url).toContain("code=SHORT_CODE");
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it("getLongLivedToken GETs /oauth/access_token with grant_type=fb_exchange_token", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { access_token: "LONG_TOKEN", expires_in: 5183944 } }));
    const res = await client(impl).getLongLivedToken("SHORT_TOKEN");
    expect(res).toEqual({ accessToken: "LONG_TOKEN", expiresInSec: 5183944 });
    expect(calls[0]!.url).toContain("grant_type=fb_exchange_token");
    expect(calls[0]!.url).toContain("fb_exchange_token=SHORT_TOKEN");
  });

  it("listManagedPages GETs /me/accounts with Authorization: Bearer and maps pages", async () => {
    const { impl, calls } = fakeFetch(() => ({
      json: { data: [{ id: "PAGE_1", name: "Acme Shop", access_token: "PAGE_TOKEN_1" }] },
    }));
    const res = await client(impl).listManagedPages("USER_TOKEN");
    expect(res).toEqual([{ pageId: "PAGE_1", name: "Acme Shop", pageAccessToken: "PAGE_TOKEN_1" }]);
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/me/accounts`);
    expect(calls[0]!.headers.authorization).toBe("Bearer USER_TOKEN");
    expect(calls[0]!.url).not.toContain("USER_TOKEN"); // token never in the URL
  });

  it("getPageInstagram GETs the page with fields=instagram_business_account", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { instagram_business_account: { id: "IG_1" } } }));
    const res = await client(impl).getPageInstagram("PAGE_1", "PAGE_TOKEN_1");
    expect(res).toEqual({ igId: "IG_1" });
    expect(calls[0]!.url).toContain("/PAGE_1?");
    expect(calls[0]!.url).toContain("fields=instagram_business_account");
    expect(calls[0]!.headers.authorization).toBe("Bearer PAGE_TOKEN_1");
  });

  it("getPageInstagram returns null when the page has no linked IG account", async () => {
    const { impl } = fakeFetch(() => ({ json: {} }));
    const res = await client(impl).getPageInstagram("PAGE_1", "PAGE_TOKEN_1");
    expect(res).toBeNull();
  });

  it("subscribePageApp POSTs /{pageId}/subscribed_apps with the full messaging field list (C12) and Authorization: Bearer", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).subscribePageApp("PAGE_1", "PAGE_TOKEN_1");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      `https://graph.facebook.com/${VERSION}/PAGE_1/subscribed_apps?subscribed_fields=messages%2Cmessaging_postbacks%2Cmessaging_optins%2Cmessage_deliveries%2Cmessage_reads`,
    );
    expect(calls[0]!.headers.authorization).toBe("Bearer PAGE_TOKEN_1");
  });

  it("unsubscribePageApp DELETEs /{pageId}/subscribed_apps", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).unsubscribePageApp("PAGE_1", "PAGE_TOKEN_1");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/PAGE_1/subscribed_apps`);
    expect(calls[0]!.headers.authorization).toBe("Bearer PAGE_TOKEN_1");
  });

  it("waRegisterPhone POSTs /{phoneNumberId}/register with the pin body", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).waRegisterPhone("106540352242922", "WA_TOKEN", "246813");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/106540352242922/register`);
    expect(calls[0]!.headers.authorization).toBe("Bearer WA_TOKEN");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ messaging_product: "whatsapp", pin: "246813" });
  });

  it("subscribeWabaApp POSTs /{wabaId}/subscribed_apps?subscribed_fields=messages (C12) with Authorization: Bearer", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).subscribeWabaApp("WABA_1", "WA_TOKEN");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/WABA_1/subscribed_apps?subscribed_fields=messages`);
    expect(calls[0]!.headers.authorization).toBe("Bearer WA_TOKEN");
  });

  it("unsubscribeWabaApp DELETEs /{wabaId}/subscribed_apps", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).unsubscribeWabaApp("WABA_1", "WA_TOKEN");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/WABA_1/subscribed_apps`);
  });

  it("throws MetaGraphError with the Graph error message + code, never the token, on a Graph error envelope", async () => {
    const { impl } = fakeFetch(() => ({
      status: 400,
      json: { error: { message: "Invalid OAuth access token", code: 190, error_subcode: 463 } },
    }));
    const err = await client(impl).listManagedPages("USER_TOKEN_SECRET").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect((err as MetaGraphError).code).toBe(190);
    expect((err as MetaGraphError).subcode).toBe(463);
    expect((err as MetaGraphError).message).toContain("Invalid OAuth access token");
    expect((err as MetaGraphError).message).not.toContain("USER_TOKEN_SECRET");
  });

  it("throws MetaGraphError when the Graph response reports success:false", async () => {
    const { impl } = fakeFetch(() => ({ json: { success: false } }));
    const err = await client(impl).subscribePageApp("PAGE_1", "PAGE_TOKEN_1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
  });

  it("wraps a network failure (thrown fetch) in MetaGraphError, never the token", async () => {
    const impl: MetaFetchLike = async () => {
      throw new Error("getaddrinfo ENOTFOUND graph.facebook.com");
    };
    const err = await client(impl).subscribeWabaApp("WABA_1", "SECRET_TOKEN").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect((err as MetaGraphError).message).not.toContain("SECRET_TOKEN");
  });

  it("throws a clear error when app id/secret are not configured (no network call)", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: {} }));
    const bare = new HttpMetaGraphClient({ fetchImpl: impl, graphVersion: VERSION, env: {} });
    const err = await bare.exchangeCode("CODE").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(calls).toHaveLength(0);
  });
});

describe("MockMetaGraphClient (C2 — constructed as new MockMetaGraphClient(overrides?))", () => {
  it("uses overridden methods and records every call for later-task tests", async () => {
    const mock = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "PAGE_1", name: "Acme", pageAccessToken: "PT_1" }],
      getPageInstagram: async (pageId) => (pageId === "PAGE_1" ? { igId: "IG_1" } : null),
    });

    const exchanged = await mock.exchangeCode("CODE");
    const longLived = await mock.getLongLivedToken(exchanged.accessToken);
    const pages = await mock.listManagedPages(longLived.accessToken);
    const ig = await mock.getPageInstagram("PAGE_1", pages[0]!.pageAccessToken);
    await mock.subscribePageApp("PAGE_1", pages[0]!.pageAccessToken);

    expect(pages).toEqual([{ pageId: "PAGE_1", name: "Acme", pageAccessToken: "PT_1" }]);
    expect(ig).toEqual({ igId: "IG_1" });
    expect(mock.calls.map((c) => c.method)).toEqual([
      "exchangeCode",
      "getLongLivedToken",
      "listManagedPages",
      "getPageInstagram",
      "subscribePageApp",
    ]);
  });

  it("falls back to safe defaults (empty pages, no linked IG, no-op subscribe) when unconfigured", async () => {
    const mock = new MockMetaGraphClient();
    await expect(mock.listManagedPages("token")).resolves.toEqual([]);
    await expect(mock.getPageInstagram("PAGE_1", "token")).resolves.toBeNull();
    await expect(mock.subscribePageApp("PAGE_1", "token")).resolves.toBeUndefined();
    expect(mock.calls.map((c) => c.method)).toEqual(["listManagedPages", "getPageInstagram", "subscribePageApp"]);
  });

  it("failOn fires ONCE for the targeted method, then a later call to that same method proceeds normally", async () => {
    const err = new MetaGraphError("mock failure: subscribePageApp");
    const mock = new MockMetaGraphClient({ failOn: { method: "subscribePageApp", error: err } });

    await expect(mock.subscribePageApp("PAGE_1", "PT_1")).rejects.toBe(err);
    await expect(mock.subscribePageApp("PAGE_2", "PT_2")).resolves.toBeUndefined();
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls.map((c) => c.args)).toEqual([
      ["PAGE_1", "PT_1"],
      ["PAGE_2", "PT_2"],
    ]);
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**
```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/meta-graph.test.ts
```
Expected output (module doesn't exist yet):
```
 FAIL  src/channels/meta-graph.test.ts [ src/channels/meta-graph.test.ts ]
Error: Failed to resolve import "./meta-graph" from "src/channels/meta-graph.test.ts". Does the file exist?

 Test Files  1 failed (1)
      Tests  no tests
```

- [ ] **Step 3: Implement**

`packages/core/src/channels/meta-graph.ts`:
```ts
/**
 * Injectable Meta Graph API port for the SP1 Embedded-Signup CONNECT flow
 * (docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4,
 * §10). Everything the connect flow needs from Graph — code exchange,
 * long-lived token exchange, listing a user's managed Pages, resolving a
 * Page's linked Instagram account, `subscribed_apps` for Pages and WABAs, and
 * WhatsApp phone registration — goes through this ONE injectable interface so
 * meta-connect.ts / whatsapp/signup.ts / token-refresh.ts (Tasks 4-6) are
 * fully unit-testable against MockMetaGraphClient below, with no live
 * credential and no network.
 *
 * NAMING COLLISION (read before wiring this into the barrel): this file's
 * `MetaGraphClient` is a DIFFERENT, wider interface than the send-only
 * `MetaGraphClient` already exported by ./messenger/meta.ts (re-exported into
 * the @chaty/core barrel via channels/index.ts -> ./messenger/index). Do NOT
 * add `export * from "./meta-graph"` to channels/index.ts — verified via a
 * standalone tsc repro that it throws TS2308 (ambiguous duplicate
 * `MetaGraphClient` export). This task's own Step 3b instead adds a
 * TARGETED named re-export (`export { HttpMetaGraphClient, MetaGraphError,
 * MockMetaGraphClient, type MetaGraphClient, ... } from "./meta-graph";`) —
 * an explicit named export always wins over an ambiguous star-export, so
 * `MetaGraphClient` resolves to THIS interface everywhere `@chaty/core` is
 * the import source, with no rename needed.
 *
 * Every HTTP call carries a caller-supplied token (page/user/WABA) ONLY as a
 * request-scoped `Authorization: Bearer` header — never in the URL, never in
 * a thrown error message, never logged (mirrors HttpWhatsAppGraphClient /
 * HttpTelegramBotClient). The code-exchange endpoints (`exchangeCode`,
 * `getLongLivedToken`) are the one documented exception: Graph's
 * `/oauth/access_token` takes `client_secret`/`code` as query params by
 * design (verify vs Graph {version} at build) — this module still never logs
 * the constructed URL.
 *
 * Timeout follows the embeddings/litellm.ts pattern: `AbortSignal.timeout`
 * passed straight into the fetch init.
 */
import { META_GRAPH_BASE, metaAppSecret, metaGraphVersion } from "./messenger/meta";

/** Default per-request abort timeout (connect-flow calls, not bulk). */
export const DEFAULT_META_GRAPH_TIMEOUT_MS = 20_000;

/** Minimal fetch shape so tests inject a fake without DOM lib types (mirrors WhatsAppFetchLike/FetchLike). */
export type MetaFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/** Raised for any Graph call failure. `message`/`code`/`subcode` never contain a token. */
export class MetaGraphError extends Error {
  readonly code?: number;
  readonly subcode?: number;

  constructor(message: string, opts: { code?: number; subcode?: number } = {}) {
    super(message);
    this.name = "MetaGraphError";
    if (opts.code !== undefined) this.code = opts.code;
    if (opts.subcode !== undefined) this.subcode = opts.subcode;
  }
}

/**
 * The injectable Graph port the SP1 connect flow depends on (LOCKED CONTRACT
 * names/shapes — Tasks 4-6 call these verbatim).
 */
export interface MetaGraphClient {
  /** Exchange the Embedded-Signup short-lived `code` for a user access token. */
  exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }>;
  /** Exchange a short-lived token for Meta's long-lived (~60d) token. */
  getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }>;
  /** List the Pages the user granted, each with its own Page access token. */
  listManagedPages(
    userToken: string,
  ): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>>;
  /** Resolve the Page's linked Instagram Professional account, if any. */
  getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null>;
  /** Subscribe this app to the Page's messaging webhooks — mandatory or no webhooks arrive. */
  subscribePageApp(pageId: string, pageToken: string): Promise<void>;
  /** Unsubscribe on disconnect. */
  unsubscribePageApp(pageId: string, pageToken: string): Promise<void>;
  /** Register the WhatsApp phone number (Cloud API two-step verification PIN). */
  waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void>;
  /** Subscribe this app to the WABA's webhooks — mandatory or no webhooks arrive. */
  subscribeWabaApp(wabaId: string, token: string): Promise<void>;
  /** Unsubscribe on disconnect. */
  unsubscribeWabaApp(wabaId: string, token: string): Promise<void>;
}

export interface HttpMetaGraphClientOptions {
  /** Meta App ID (client_id) for the code/token exchange. Falls back to env.META_APP_ID. */
  appId?: string;
  /** Meta App Secret (client_secret) — never logged. Falls back to metaAppSecret(env) (env.META_APP_SECRET). */
  appSecret?: string;
  /** default META_GRAPH_BASE (https://graph.facebook.com). */
  baseUrl?: string;
  /** default metaGraphVersion(env) — reads env.META_GRAPH_VERSION, else "v21.0". */
  graphVersion?: string;
  /** injected for tests; defaults to global fetch. */
  fetchImpl?: MetaFetchLike;
  /** default DEFAULT_META_GRAPH_TIMEOUT_MS. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

/** Shape of every Graph response field this client reads, across all 9 calls. */
interface GraphResponse {
  error?: { message?: string; code?: number; error_subcode?: number; type?: string };
  success?: boolean;
  access_token?: string;
  expires_in?: number;
  data?: Array<{ id?: string; name?: string; access_token?: string }>;
  instagram_business_account?: { id?: string };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildQuery(query?: Record<string, string>): string {
  if (!query) return "";
  const qs = new URLSearchParams(query).toString();
  return qs ? `?${qs}` : "";
}

export class HttpMetaGraphClient implements MetaGraphClient {
  private readonly baseUrl: string;
  private readonly version: string;
  private readonly fetchImpl: MetaFetchLike;
  private readonly timeoutMs: number;
  private readonly appId: string | undefined;
  private readonly appSecret: string | undefined;

  constructor(opts: HttpMetaGraphClientOptions = {}) {
    const env = opts.env ?? process.env;
    this.baseUrl = (opts.baseUrl ?? META_GRAPH_BASE).replace(/\/+$/, "");
    this.version = opts.graphVersion ?? metaGraphVersion(env);
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as MetaFetchLike);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_META_GRAPH_TIMEOUT_MS;
    const appId = opts.appId ?? env.META_APP_ID?.trim();
    this.appId = appId ? appId : undefined;
    this.appSecret = opts.appSecret ?? metaAppSecret(env) ?? undefined;
  }

  private appCreds(): { appId: string; appSecret: string } {
    if (!this.appId || !this.appSecret) {
      throw new MetaGraphError("META_APP_ID / META_APP_SECRET not configured — cannot exchange a code/token");
    }
    return { appId: this.appId, appSecret: this.appSecret };
  }

  private async request(
    method: string,
    path: string,
    opts: { query?: Record<string, string>; body?: Record<string, unknown>; token?: string } = {},
  ): Promise<GraphResponse> {
    const url = `${this.baseUrl}/${this.version}${path}${buildQuery(opts.query)}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    // The token is a request-scoped Authorization header only — NEVER the URL, NEVER logged.
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;

    let res: { ok: boolean; status: number; text: () => Promise<string> };
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new MetaGraphError(`meta graph request failed: ${errText(err)}`);
    }

    const raw = await res.text();
    let parsed: GraphResponse = {};
    try {
      parsed = raw ? (JSON.parse(raw) as GraphResponse) : {};
    } catch {
      /* non-JSON body */
    }
    if (!res.ok || parsed.error) {
      throw new MetaGraphError(parsed.error?.message ?? `HTTP ${res.status}`, {
        ...(parsed.error?.code !== undefined ? { code: parsed.error.code } : {}),
        ...(parsed.error?.error_subcode !== undefined ? { subcode: parsed.error.error_subcode } : {}),
      });
    }
    if (parsed.success === false) {
      throw new MetaGraphError("meta graph request reported success:false");
    }
    return parsed;
  }

  async exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    const { appId, appSecret } = this.appCreds();
    // verify vs Graph {version} at build — the Embedded-Signup JS-SDK code exchange endpoint/response.
    const json = await this.request("GET", "/oauth/access_token", {
      query: { client_id: appId, client_secret: appSecret, code },
    });
    const accessToken = json.access_token;
    if (!accessToken) throw new MetaGraphError("code exchange returned no access_token");
    return json.expires_in !== undefined ? { accessToken, expiresInSec: json.expires_in } : { accessToken };
  }

  async getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    const { appId, appSecret } = this.appCreds();
    const json = await this.request("GET", "/oauth/access_token", {
      query: {
        grant_type: "fb_exchange_token",
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: shortToken,
      },
    });
    const accessToken = json.access_token;
    if (!accessToken) throw new MetaGraphError("long-lived token exchange returned no access_token");
    return json.expires_in !== undefined ? { accessToken, expiresInSec: json.expires_in } : { accessToken };
  }

  async listManagedPages(
    userToken: string,
  ): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>> {
    const json = await this.request("GET", "/me/accounts", { token: userToken });
    const rows = json.data ?? [];
    const out: Array<{ pageId: string; name: string; pageAccessToken: string }> = [];
    for (const row of rows) {
      if (!row.id || !row.access_token) continue;
      out.push({ pageId: row.id, name: row.name ?? "", pageAccessToken: row.access_token });
    }
    return out;
  }

  async getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null> {
    const json = await this.request("GET", `/${encodeURIComponent(pageId)}`, {
      query: { fields: "instagram_business_account" },
      token: pageToken,
    });
    const igId = json.instagram_business_account?.id;
    return igId ? { igId } : null;
  }

  async subscribePageApp(pageId: string, pageToken: string): Promise<void> {
    // subscribed_fields (C12): verify vs Graph {version} at build — the exact
    // field list Meta requires for Messenger + IG messaging. IG DMs ride the
    // linked Page's own subscription (design §3/C12) — there is no separate
    // IG subscribe call.
    await this.request("POST", `/${encodeURIComponent(pageId)}/subscribed_apps`, {
      query: {
        subscribed_fields: "messages,messaging_postbacks,messaging_optins,message_deliveries,message_reads",
      },
      token: pageToken,
    });
  }

  async unsubscribePageApp(pageId: string, pageToken: string): Promise<void> {
    await this.request("DELETE", `/${encodeURIComponent(pageId)}/subscribed_apps`, { token: pageToken });
  }

  async waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void> {
    await this.request("POST", `/${encodeURIComponent(phoneNumberId)}/register`, {
      body: { messaging_product: "whatsapp", pin },
      token,
    });
  }

  async subscribeWabaApp(wabaId: string, token: string): Promise<void> {
    // subscribed_fields (C12): verify vs Graph {version} at build.
    await this.request("POST", `/${encodeURIComponent(wabaId)}/subscribed_apps`, {
      query: { subscribed_fields: "messages" },
      token,
    });
  }

  async unsubscribeWabaApp(wabaId: string, token: string): Promise<void> {
    await this.request("DELETE", `/${encodeURIComponent(wabaId)}/subscribed_apps`, { token });
  }
}

// ---------------------------------------------------------------------------
// MockMetaGraphClient — for Tasks 4-6's unit tests (no network, no live creds).
// C2 (SHARED CONTRACT v2): constructed as `new MockMetaGraphClient(overrides?)`
// — no fixture-array config object. Every method has a safe built-in default
// (empty list / null / no-op); passing a same-named function in `overrides`
// replaces just that method. `.calls` is ALWAYS populated, for both
// default and overridden methods, so every task's tests can assert
// invocation the same way regardless of whether they configured that call.
// ---------------------------------------------------------------------------

export type MetaGraphMethod = keyof MetaGraphClient;

export interface MetaGraphCallLog {
  method: MetaGraphMethod;
  args: unknown[];
}

/**
 * A scriptable, recording MetaGraphClient double (C2). Pass `overrides` to
 * replace any subset of the 9 methods with a custom implementation (e.g. to
 * return specific pages, or fail conditionally on an argument). Pass
 * `failOn: { method, error }` to make the FIRST call to that method throw
 * `error` — a one-shot trigger, so a SECOND call to the same method (e.g. the
 * second Page in a multi-Page signup) proceeds normally via its override/
 * default. This one-shot design is what makes per-endpoint failure-isolation
 * tests possible (C7/C8: "fail exactly one of two", not "fail every call").
 */
export class MockMetaGraphClient implements MetaGraphClient {
  readonly calls: MetaGraphCallLog[] = [];
  private readonly overrides: Partial<MetaGraphClient>;
  private readonly failOn: { method: MetaGraphMethod; error: MetaGraphError } | undefined;
  private failOnFired = false;

  constructor(
    overrides: Partial<MetaGraphClient> & { failOn?: { method: MetaGraphMethod; error: MetaGraphError } } = {},
  ) {
    const { failOn, ...rest } = overrides;
    this.overrides = rest;
    this.failOn = failOn;
  }

  /** Record the call, then throw once if `failOn` targets this method. */
  private touch(method: MetaGraphMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failOn && this.failOn.method === method && !this.failOnFired) {
      this.failOnFired = true;
      throw this.failOn.error;
    }
  }

  async exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    this.touch("exchangeCode", [code]);
    return this.overrides.exchangeCode ? this.overrides.exchangeCode(code) : { accessToken: "mock-user-token" };
  }

  async getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }> {
    this.touch("getLongLivedToken", [shortToken]);
    return this.overrides.getLongLivedToken
      ? this.overrides.getLongLivedToken(shortToken)
      : { accessToken: "mock-long-lived-token" };
  }

  async listManagedPages(
    userToken: string,
  ): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>> {
    this.touch("listManagedPages", [userToken]);
    return this.overrides.listManagedPages ? this.overrides.listManagedPages(userToken) : [];
  }

  async getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null> {
    this.touch("getPageInstagram", [pageId, pageToken]);
    return this.overrides.getPageInstagram ? this.overrides.getPageInstagram(pageId, pageToken) : null;
  }

  async subscribePageApp(pageId: string, pageToken: string): Promise<void> {
    this.touch("subscribePageApp", [pageId, pageToken]);
    if (this.overrides.subscribePageApp) await this.overrides.subscribePageApp(pageId, pageToken);
  }

  async unsubscribePageApp(pageId: string, pageToken: string): Promise<void> {
    this.touch("unsubscribePageApp", [pageId, pageToken]);
    if (this.overrides.unsubscribePageApp) await this.overrides.unsubscribePageApp(pageId, pageToken);
  }

  async waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void> {
    this.touch("waRegisterPhone", [phoneNumberId, token, pin]);
    if (this.overrides.waRegisterPhone) await this.overrides.waRegisterPhone(phoneNumberId, token, pin);
  }

  async subscribeWabaApp(wabaId: string, token: string): Promise<void> {
    this.touch("subscribeWabaApp", [wabaId, token]);
    if (this.overrides.subscribeWabaApp) await this.overrides.subscribeWabaApp(wabaId, token);
  }

  async unsubscribeWabaApp(wabaId: string, token: string): Promise<void> {
    this.touch("unsubscribeWabaApp", [wabaId, token]);
    if (this.overrides.unsubscribeWabaApp) await this.overrides.unsubscribeWabaApp(wabaId, token);
  }
}
```

Edit `packages/core/src/channels/index.ts` — insert immediately after Task 2's `./connections` export block (before the `// Concrete customer-channel adapters` comment):

```ts
export {
  DEFAULT_META_GRAPH_TIMEOUT_MS,
  HttpMetaGraphClient,
  MetaGraphError,
  MockMetaGraphClient,
  type HttpMetaGraphClientOptions,
  type MetaFetchLike,
  type MetaGraphCallLog,
  type MetaGraphClient,
  type MetaGraphMethod,
} from "./meta-graph";
```

- [ ] **Step 4: Run it, expect PASS**
```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/meta-graph.test.ts
```
Expected output:
```
 ✓ src/channels/meta-graph.test.ts (17 tests) 15ms

 Test Files  1 passed (1)
      Tests  17 passed (17)
```

- [ ] **Step 5: Typecheck + commit**
```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/meta-graph.ts packages/core/src/channels/meta-graph.test.ts packages/core/src/channels/index.ts
git commit -m "feat(core): add injectable MetaGraphClient port + HTTP impl for Embedded Signup (SP1)"
```

---

### Task 4: `completeMetaConnect` — Messenger + Instagram Embedded Signup completion
**Files:**
- Create: `packages/core/src/channels/meta-connect.ts`
- Test: `packages/core/src/channels/meta-connect.test.ts`
- Modify: `packages/core/src/channels/index.ts` (append `export * from "./meta-connect";` immediately after Task 3's `./meta-graph` named-export block, before the `// Concrete customer-channel adapters` comment — no collision: nothing else exports `completeMetaConnect`/`CompleteMetaConnectInput`)

**Interfaces:**
Consumes (Task 3 — `packages/core/src/channels/meta-graph.ts`, verbatim per C1; Task 2 — `packages/core/src/channels/connections.ts`, verbatim per C4):
```ts
export interface MetaGraphClient {
  exchangeCode(code: string): Promise<{ accessToken: string; expiresInSec?: number }>;
  getLongLivedToken(shortToken: string): Promise<{ accessToken: string; expiresInSec?: number }>;
  listManagedPages(userToken: string): Promise<Array<{ pageId: string; name: string; pageAccessToken: string }>>;
  getPageInstagram(pageId: string, pageToken: string): Promise<{ igId: string } | null>;
  subscribePageApp(pageId: string, pageToken: string): Promise<void>;
  unsubscribePageApp(pageId: string, pageToken: string): Promise<void>;
  waRegisterPhone(phoneNumberId: string, token: string, pin: string): Promise<void>;
  subscribeWabaApp(wabaId: string, token: string): Promise<void>;
  unsubscribeWabaApp(wabaId: string, token: string): Promise<void>;
}
// MockMetaGraphClient implements MetaGraphClient (C2): `new MockMetaGraphClient(overrides?)`
// where overrides is `Partial<MetaGraphClient> & { failOn?: { method; error } }`.
// `.calls: Array<{ method; args }>` records EVERY call, default or overridden.
// `failOn` fires ONCE for its targeted method, then later calls to that method
// proceed normally (via override or built-in default) — this is what makes the
// C7 per-Page failure-isolation test below possible.
export interface ConnectedEndpoint {
  platform: "messenger" | "instagram" | "whatsapp";
  externalRef: string;
  credentials: Record<string, unknown>;
  expiresAt: Date | null;
  metadata: Record<string, unknown>;
  status: "active" | "failed";
}
```
Produces (for the web route task, `apps/web/src/app/api/admin/channels/meta/connect/route.ts`, and any future SP1 task that fans out over Messenger/IG rows):
```ts
export interface CompleteMetaConnectInput { code: string; platformGroup: "meta" }
export async function completeMetaConnect(
  client: MetaGraphClient,
  input: CompleteMetaConnectInput,
): Promise<ConnectedEndpoint[]>
```

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/src/channels/meta-connect.test.ts
/**
 * completeMetaConnect — pure unit tests against MockMetaGraphClient (Task 3).
 * No DB, no network: all Graph HTTP is behind the injected MetaGraphClient.
 */
import { describe, expect, it } from "vitest";
import type { ConnectedEndpoint } from "./connections";
import { completeMetaConnect } from "./meta-connect";
import { MetaGraphError, MockMetaGraphClient } from "./meta-graph";

describe("completeMetaConnect", () => {
  it("subscribes and emits one messenger row per page (no IG linked)", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [
        { pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" },
        { pageId: "page-2", name: "Acme Outlet", pageAccessToken: "page-token-2" },
      ],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.platform === "messenger")).toBe(true);
    expect(rows.every((r) => r.status === "active")).toBe(true);
    expect(rows.map((r) => r.externalRef)).toEqual(["page-1", "page-2"]);
    expect(rows.map((r) => r.credentials)).toEqual([
      { pageId: "page-1", pageAccessToken: "page-token-1" },
      { pageId: "page-2", pageAccessToken: "page-token-2" },
    ]);

    // subscribed_apps is mandatory for every page, IG-linked or not.
    const subscribeCalls = client.calls.filter((c) => c.method === "subscribePageApp");
    expect(subscribeCalls.map((c) => c.args)).toEqual([
      ["page-1", "page-token-1"],
      ["page-2", "page-token-2"],
    ]);
  });

  it("a page with a linked IG account yields 2 rows sharing the same page token", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      getPageInstagram: async () => ({ igId: "ig-1" }),
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    const messenger = rows.find((r) => r.platform === "messenger")!;
    const instagram = rows.find((r) => r.platform === "instagram")!;
    expect(messenger.externalRef).toBe("page-1");
    expect(instagram.externalRef).toBe("ig-1");
    expect(messenger.credentials).toEqual({ pageId: "page-1", pageAccessToken: "page-token-1" });
    // SAME page token shared by both rows, shaped per-platform (C3).
    expect(instagram.credentials).toEqual({
      pageId: "page-1",
      pageAccessToken: "page-token-1",
      igId: "ig-1",
    });
    expect(client.calls.filter((c) => c.method === "subscribePageApp")).toHaveLength(1); // once per PAGE, not per row
    expect(client.calls.filter((c) => c.method === "getPageInstagram").map((c) => c.args)).toEqual([
      ["page-1", "page-token-1"],
    ]);
  });

  it("a page without a linked IG account yields exactly 1 row", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.platform).toBe("messenger");
  });

  it("always writes expiresAt: null, even when the long-lived exchange reports an expiry (C6 — a Page token does not carry its own)", async () => {
    const client = new MockMetaGraphClient({
      getLongLivedToken: async () => ({ accessToken: "long-lived-xyz", expiresInSec: 3600 }),
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      getPageInstagram: async () => ({ igId: "ig-1" }),
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.expiresAt).toBeNull();
    }
  });

  it("isolates a per-page subscribe failure (C7): the failing Page persists 'failed', the other still persists 'active'", async () => {
    const failure = new MetaGraphError("mock: subscribed_apps rejected for this Page", { code: 200 });
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [
        { pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" },
        { pageId: "page-2", name: "Acme Outlet", pageAccessToken: "page-token-2" },
      ],
      failOn: { method: "subscribePageApp", error: failure },
    });

    const rows: ConnectedEndpoint[] = await completeMetaConnect(client, {
      code: "signup-code",
      platformGroup: "meta",
    });

    expect(rows).toHaveLength(2);
    const failed = rows.find((r) => r.externalRef === "page-1")!;
    const active = rows.find((r) => r.externalRef === "page-2")!;
    expect(failed.status).toBe("failed");
    expect(typeof failed.metadata["error"]).toBe("string");
    expect(active.status).toBe("active");
    // Both Pages' subscribePageApp were attempted — the mock's one-shot failOn
    // only intercepts the FIRST call, proving the loop did not abort after
    // page-1's failure (the whole point of C7).
    expect(client.calls.filter((c) => c.method === "subscribePageApp")).toHaveLength(2);
  });
});
```

- [ ] **Step 2: Run it, expect FAIL** — command:

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/meta-connect.test.ts
```

Expected: fails to resolve — `Error: Cannot find module './meta-connect' imported from .../packages/core/src/channels/meta-connect.test.ts` (the file doesn't exist yet); the whole suite is red (0 passed, 1 failed to collect).

- [ ] **Step 3: Implement**

```ts
// packages/core/src/channels/meta-connect.ts
/**
 * Meta Embedded Signup completion — Messenger + Instagram (design §4/§6/§9,
 * SP1, SHARED CONTRACT v2 C6/C7). Pure: no DB, no encryption, no persistence.
 * Given the short-lived `code` the client JS SDK (Facebook Login for
 * Business) handed back, this walks the full Graph exchange and returns one
 * ConnectedEndpoint row per messaging surface; the web route
 * (apps/web/src/app/api/admin/channels/meta/connect/route.ts) persists them
 * via connections.ts's upsertChannelConnection.
 *
 * Flow (design §3/§4):
 *   1. exchangeCode(code)               -> short-lived user token
 *   2. getLongLivedToken(shortToken)    -> long-lived user token (~60d)
 *   3. listManagedPages(longLivedToken) -> every Page granted in this signup
 *   4. per Page, in its OWN try/catch (C7 — one Page's Graph failure must
 *      never discard another Page's already-successful connection):
 *        a. subscribePageApp(pageId, pageToken) — MANDATORY (design §3: no
 *           subscribed_apps call means Messenger/IG webhooks never arrive).
 *           Called even when the page has no linked IG account.
 *        b. emit a `messenger` row: externalRef = pageId, credentials =
 *           {pageId, pageAccessToken} (C3), status "active"
 *        c. getPageInstagram(pageId, pageToken) — if a Professional account is
 *           linked, emit an `instagram` row: externalRef = igId, credentials =
 *           {pageId, pageAccessToken, igId} (C3 — SAME pageToken drives both
 *           surfaces, design §3).
 *      On ANY failure in that Page's block, push ONE `messenger` row with
 *      status "failed" and metadata.error set (secret-free — Error#message
 *      only), and continue to the NEXT Page.
 *
 * C6 — every row's expiresAt is ALWAYS `null`. The long-lived exchange's
 * `expiresInSec` describes the USER token, not the derived Page access token
 * — a Page token obtained via /me/accounts does not carry its own expiry and
 * CANNOT be refreshed with grant_type=fb_exchange_token (that endpoint is for
 * short-lived USER tokens). Inheriting the user token's expiry onto a Page/IG
 * row would make Task 6's refresh sweep try (and fail) to fb_exchange_token a
 * Page token — actively harmful, not just unused. The real lifecycle signal
 * for these rows is C8 (needs_reauth on a Graph 190), not a refresh-by-expiry
 * loop; Task 6's sweep correctly no-ops for every row this function produces.
 *
 * All Graph HTTP is behind the injectable MetaGraphClient (./meta-graph,
 * Task 3) — this function never calls fetch directly and is fully
 * unit-testable against MockMetaGraphClient.
 */
import type { ConnectedEndpoint } from "./connections";
import type { MetaGraphClient } from "./meta-graph";

export interface CompleteMetaConnectInput {
  /** The short-lived code the Meta JS SDK (Login for Business) returned. */
  code: string;
  /** Discriminator the web route's zod body carries; always "meta" for this flow. */
  platformGroup: "meta";
}

export async function completeMetaConnect(
  client: MetaGraphClient,
  input: CompleteMetaConnectInput,
): Promise<ConnectedEndpoint[]> {
  const shortLived = await client.exchangeCode(input.code);
  // C6: the long-lived USER token's expiresInSec deliberately does NOT flow
  // onto any row below — see module doc. The exchange still runs once (a
  // long-lived user token is what listManagedPages needs to enumerate Pages).
  const longLived = await client.getLongLivedToken(shortLived.accessToken);

  const pages = await client.listManagedPages(longLived.accessToken);
  const rows: ConnectedEndpoint[] = [];

  for (const page of pages) {
    try {
      // Mandatory per design §3 — without this call NO Messenger/IG webhook for
      // this Page ever arrives, regardless of whether IG is linked.
      await client.subscribePageApp(page.pageId, page.pageAccessToken);

      rows.push({
        platform: "messenger",
        externalRef: page.pageId,
        credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken },
        expiresAt: null,
        metadata: { name: page.name, subscribedAt: new Date().toISOString() },
        status: "active",
      });

      const ig = await client.getPageInstagram(page.pageId, page.pageAccessToken);
      if (ig) {
        rows.push({
          platform: "instagram",
          externalRef: ig.igId,
          // SAME page token drives both surfaces (design §3).
          credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken, igId: ig.igId },
          expiresAt: null,
          metadata: { name: page.name, pageId: page.pageId, subscribedAt: new Date().toISOString() },
          status: "active",
        });
      }
    } catch (err) {
      // C7: one Page's Graph failure must never discard another Page's
      // already-successful connection — record this Page as failed
      // (secret-free: Error#message only, never a token) and keep going.
      rows.push({
        platform: "messenger",
        externalRef: page.pageId,
        credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken },
        expiresAt: null,
        metadata: { name: page.name, error: err instanceof Error ? err.message : "graph_error" },
        status: "failed",
      });
    }
  }

  return rows;
}
```

Edit `packages/core/src/channels/index.ts` — append immediately after Task 3's `./meta-graph` named-export block (before the `// Concrete customer-channel adapters` comment):

```ts
export * from "./meta-connect";
```

- [ ] **Step 4: Run it, expect PASS** — command:

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/meta-connect.test.ts
```

Expected: 5 passed.

- [ ] **Step 5: Typecheck + commit** — commands:

```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/meta-connect.ts packages/core/src/channels/meta-connect.test.ts packages/core/src/channels/index.ts
git commit -m "feat(core): add completeMetaConnect for Messenger/Instagram Embedded Signup"
```

---

Notes for the plan integrator (not part of the task body): Task 4 assumes Task 3 lands `packages/core/src/channels/meta-graph.ts` exporting `MetaGraphClient` and `MockMetaGraphClient` with exactly the C1/C2 shape, and Task 2 lands `packages/core/src/channels/connections.ts` exporting `ConnectedEndpoint` (C4) — keep both pinned so this task's imports resolve. `packages/core/src/channels/meta-connect.ts` and its test are new files; this task also appends one barrel line to `packages/core/src/channels/index.ts` (see Files above) so `completeMetaConnect`/`CompleteMetaConnectInput` are reachable from `@chaty/core` for Task 8.

---

### Task 5: `whatsapp/signup.ts` — WhatsApp Embedded Signup connect completion

**Files:**
- Create `packages/core/src/channels/whatsapp/signup.ts`
- Test `packages/core/src/channels/whatsapp/signup.test.ts`
- Modify `packages/core/src/channels/whatsapp/index.ts:23-26` — add `export * from "./signup";` to the barrel's export block (after `export * from "./client";`, before `export * from "./verify";`; do not re-export `MetaGraphClient` itself from `signup.ts` — it would collide with the unrelated `MetaGraphClient` already exported by `./messenger/index` through the top-level `channels/index.ts` barrel)

**Interfaces:**
- Consumes: `MetaGraphClient` (type-only import) from `packages/core/src/channels/meta-graph.ts` (Task 3, per C1) — `exchangeCode(code): Promise<{accessToken, expiresInSec?}>`, `waRegisterPhone(phoneNumberId, token, pin): Promise<void>`, `subscribeWabaApp(wabaId, token): Promise<void>` (the other 6 members exist on the interface but are unused here); `ConnectedEndpoint` (type-only import) from `packages/core/src/channels/connections.ts` (Task 2, per C4).
- Produces: `completeWhatsAppConnect(client: MetaGraphClient, input: CompleteWhatsAppConnectInput): Promise<ConnectedEndpoint>`, `CompleteWhatsAppConnectInput { code: string; wabaId: string; phoneNumberId: string }`, `generateWhatsAppRegistrationPin(): string` — consumed by the web route (`apps/web/src/app/api/admin/channels/meta/connect/route.ts`) which persists the row via `upsertChannelConnection` (Task 2).

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/src/channels/whatsapp/signup.test.ts
/**
 * completeWhatsAppConnect unit tests (SP1 design §9) — pure, no DB, no network:
 * every Graph call goes through a mock MetaGraphClient.
 */
import { describe, expect, it } from "vitest";
import type { MetaGraphClient } from "../meta-graph";
import { completeWhatsAppConnect } from "./signup";

function notImplemented(name: string) {
  return () => {
    throw new Error(`unexpected call: ${name}`);
  };
}

function mockClient(overrides: Partial<MetaGraphClient> = {}): {
  client: MetaGraphClient;
  calls: {
    register: Array<{ phoneNumberId: string; token: string; pin: string }>;
    subscribe: Array<{ wabaId: string; token: string }>;
  };
} {
  const calls = {
    register: [] as Array<{ phoneNumberId: string; token: string; pin: string }>,
    subscribe: [] as Array<{ wabaId: string; token: string }>,
  };
  const client: MetaGraphClient = {
    exchangeCode: async (code) => ({ accessToken: `token-for-${code}`, expiresInSec: 5_184_000 }),
    getLongLivedToken: notImplemented("getLongLivedToken"),
    listManagedPages: notImplemented("listManagedPages"),
    getPageInstagram: notImplemented("getPageInstagram"),
    subscribePageApp: notImplemented("subscribePageApp"),
    unsubscribePageApp: notImplemented("unsubscribePageApp"),
    waRegisterPhone: async (phoneNumberId, token, pin) => {
      calls.register.push({ phoneNumberId, token, pin });
    },
    subscribeWabaApp: async (wabaId, token) => {
      calls.subscribe.push({ wabaId, token });
    },
    unsubscribeWabaApp: notImplemented("unsubscribeWabaApp"),
    ...overrides,
  };
  return { client, calls };
}

describe("completeWhatsAppConnect", () => {
  it("registers the phone and subscribes the WABA, returning one whatsapp ConnectedEndpoint", async () => {
    const { client, calls } = mockClient();

    const row = await completeWhatsAppConnect(client, {
      code: "SHORT_CODE",
      wabaId: "WABA_1",
      phoneNumberId: "PHONE_1",
    });

    expect(calls.register).toHaveLength(1);
    expect(calls.register[0]?.phoneNumberId).toBe("PHONE_1");
    expect(calls.register[0]?.token).toBe("token-for-SHORT_CODE");
    expect(calls.register[0]?.pin).toMatch(/^\d{6}$/);

    expect(calls.subscribe).toHaveLength(1);
    expect(calls.subscribe[0]).toEqual({ wabaId: "WABA_1", token: "token-for-SHORT_CODE" });

    expect(row).toEqual({
      platform: "whatsapp",
      externalRef: "PHONE_1",
      credentials: { accessToken: "token-for-SHORT_CODE", phoneNumberId: "PHONE_1" },
      expiresAt: null,
      metadata: { wabaId: "WABA_1" },
      status: "active",
    });
  });

  it("registers before subscribing", async () => {
    const order: string[] = [];
    const { client } = mockClient({
      waRegisterPhone: async () => {
        order.push("register");
      },
      subscribeWabaApp: async () => {
        order.push("subscribe");
      },
    });

    await completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" });

    expect(order).toEqual(["register", "subscribe"]);
  });

  it("always writes expiresAt: null, even when the client reports an expiry (C6 — a WhatsApp token doesn't carry one here)", async () => {
    const { client } = mockClient({
      exchangeCode: async () => ({ accessToken: "TOKEN_WITH_EXPIRY", expiresInSec: 5_184_000 }),
    });

    const row = await completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" });

    expect(row.expiresAt).toBeNull();
  });

  it("surfaces a subscribeWabaApp failure as a rejected promise, not a silent success", async () => {
    const { client, calls } = mockClient({
      subscribeWabaApp: async () => {
        throw new Error("graph_error: subscribed_apps failed");
      },
    });

    await expect(
      completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" }),
    ).rejects.toThrow("graph_error: subscribed_apps failed");

    // Registration ran (it precedes the subscribe step) — what matters is the
    // overall completion did NOT resolve to a row a route could persist.
    expect(calls.register).toHaveLength(1);
  });

  it("surfaces a waRegisterPhone failure as a rejected promise and never calls subscribeWabaApp", async () => {
    const { client, calls } = mockClient({
      waRegisterPhone: async () => {
        throw new Error("graph_error: register failed");
      },
    });

    await expect(
      completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" }),
    ).rejects.toThrow("graph_error: register failed");

    expect(calls.subscribe).toHaveLength(0);
  });

  it("rejects when phoneNumberId is blank", async () => {
    const { client } = mockClient();
    await expect(
      completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "  " }),
    ).rejects.toThrow(/required/);
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/whatsapp/signup.test.ts
```

Expected: the run fails at collection with `Error: Failed to resolve import "./signup" from "src/channels/whatsapp/signup.test.ts"` (or `Cannot find module './signup'`) — `signup.ts` does not exist yet. All 6 specs report as failed/unrun.

- [ ] **Step 3: Implement**

```typescript
// packages/core/src/channels/whatsapp/signup.ts
/**
 * WhatsApp Embedded Signup — CONNECT completion (SP1; design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md
 * §4/§6/§9, SHARED CONTRACT v2 C6).
 *
 * The admin's WhatsApp Embedded Signup JS SDK flow returns a short-lived `code`
 * plus the `waba_id` / `phone_number_id` the tenant selected. This module
 * completes that flow SERVER-SIDE (the app secret lives behind the injected
 * MetaGraphClient, never here):
 *   (1) exchange the code for an access token (`client.exchangeCode`);
 *   (2) register the phone number on the WhatsApp Cloud API with a fresh
 *       two-step-verification PIN (`client.waRegisterPhone`) — required before
 *       the number can send/receive;
 *   (3) subscribe the app to the WABA (`client.subscribeWabaApp`) — without
 *       this call NO webhooks ever arrive for this number (design doc §3).
 *
 * C6 — the returned ConnectedEndpoint's `expiresAt` is ALWAYS `null`. The
 * WhatsApp Embedded-Signup access token this exchange produces is not a
 * per-token-expiring credential in the sense the refresh sweep (Task 6) can
 * act on; needs_reauth (C8, a Graph 190 on the sweep or a future send) is the
 * real lifecycle signal here, not a refresh-by-expiry loop. `expiresInSec` on
 * `client.exchangeCode`'s result is deliberately never read for this purpose.
 *
 * PURE — no DB, no direct HTTP. All Graph calls go through the injectable
 * MetaGraphClient (../meta-graph, Task 3) so this is fully unit-testable with
 * a mock. The caller (the connect web route) persists the returned
 * ConnectedEndpoint via connections.ts's upsertChannelConnection inside
 * withTenant — that DB write does NOT happen here.
 *
 * FAIL CLOSED: this function does not catch anything. A rejected
 * waRegisterPhone or subscribeWabaApp call propagates as a rejected promise —
 * there is only ONE endpoint here (unlike Task 4's multi-Page fan-out), so
 * there is no "other endpoint" to isolate a failure from; the route (Task 8)
 * maps the rejection to its own `{ok:false}` result. Never a silent partial
 * success with no working webhook.
 */
import { randomInt } from "node:crypto";
import type { ConnectedEndpoint } from "../connections";
import type { MetaGraphClient } from "../meta-graph";

export interface CompleteWhatsAppConnectInput {
  /** Short-lived code returned by the WhatsApp Embedded Signup JS SDK. */
  code: string;
  /** The WABA (WhatsApp Business Account) id the tenant selected in the SDK flow. */
  wabaId: string;
  /** The phone_number_id the tenant selected in the SDK flow — becomes external_ref. */
  phoneNumberId: string;
}

/**
 * A fresh 6-digit two-step-verification PIN for POST /{phone-number-id}/register.
 * Embedded Signup does not surface an existing PIN, so connect mints a new one
 * per registration (the Cloud API accepts re-registering a number with a new
 * PIN — it resets 2FA on that number). Used only for this call; never
 * persisted, never logged.
 */
export function generateWhatsAppRegistrationPin(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * Complete a WhatsApp Embedded Signup connect: exchange the code, register the
 * phone number, subscribe the app to the WABA, and return the one
 * ConnectedEndpoint the caller persists as channel_connections(platform="whatsapp").
 */
export async function completeWhatsAppConnect(
  client: MetaGraphClient,
  input: CompleteWhatsAppConnectInput,
): Promise<ConnectedEndpoint> {
  const code = input.code.trim();
  const wabaId = input.wabaId.trim();
  const phoneNumberId = input.phoneNumberId.trim();
  if (!code || !wabaId || !phoneNumberId) {
    throw new Error("completeWhatsAppConnect: code, wabaId, and phoneNumberId are all required");
  }

  // C6: expiresInSec is deliberately never read — see module doc.
  const { accessToken } = await client.exchangeCode(code);

  const pin = generateWhatsAppRegistrationPin();
  await client.waRegisterPhone(phoneNumberId, accessToken, pin);

  // Mandatory — without this call no inbound webhooks ever arrive (design §3).
  await client.subscribeWabaApp(wabaId, accessToken);

  return {
    platform: "whatsapp",
    externalRef: phoneNumberId,
    credentials: { accessToken, phoneNumberId },
    expiresAt: null,
    metadata: { wabaId },
    status: "active",
  };
}
```

Edit `packages/core/src/channels/whatsapp/index.ts:23-26`:

```typescript
// before
export * from "./client";
export * from "./verify";
export * from "./parse";
export * from "./adapter";

// after
export * from "./client";
export * from "./signup";
export * from "./verify";
export * from "./parse";
export * from "./adapter";
```

- [ ] **Step 4: Run it, expect PASS**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/whatsapp/signup.test.ts
```

Expected: `Test Files 1 passed`, `Tests 6 passed`.

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/whatsapp/signup.ts packages/core/src/channels/whatsapp/signup.test.ts packages/core/src/channels/whatsapp/index.ts
git commit -m "feat(core): add WhatsApp Embedded Signup connect completion"
```

---

### Task 6: `refreshDueTokens` — channel token-refresh sweep

**Files:**
- Create: `packages/core/src/channels/token-refresh.ts`
- Modify: `packages/core/src/channels/index.ts` (append `export * from "./token-refresh";` after the file's LAST export line at the point this task runs — originally `export * from "./whatsapp/index";` at line 46, but Tasks 2/3/4 will each have already inserted a named-export block earlier in the file by the time this task lands, shifting every line number below their inserts; anchor on the literal text `export * from "./whatsapp/index";`, not a specific line number)
- Test: `packages/core/src/channels/token-refresh.test.ts`

**Interfaces:**
Consumes — `MetaGraphClient.getLongLivedToken(shortToken: string): Promise<{accessToken: string; expiresInSec?: number}>` and `MetaGraphError` (`.code: number | undefined`) (Task 3, `packages/core/src/channels/meta-graph.ts`, per C1) · `markNeedsReauth(tenantId: string, id: string): Promise<void>` (Task 2, `packages/core/src/channels/connections.ts`, per C5) · `channelConnections` table with `expiresAt` (nullable timestamptz) + `credentials` ($type<string>, ciphertext) columns (Task 1 migration, `packages/db/src/schema.ts`) · `encryptCredential`/`decryptCredential` (`packages/core/src/crypto/credential.ts:128`/`:165`) · `dangerouslyCrossTenantDb`, `withTenant`, `channelConnections` (`@chaty/db`) · `drizzleOperators` (`packages/core/src/products/operators.ts`) · `ChannelPlatform` (`./types`).
Produces — `refreshDueTokens(client: MetaGraphClient, now: Date, options: RefreshDueTokensOptions): Promise<RefreshDueTokensResult>`, `RefreshDueTokensOptions { withinMs: number }`, `RefreshDueTokensResult { refreshed: number; needsReauth: number; failed: number }` (C8 — exactly these three fields, no `checked`), all exported from `packages/core/src/channels/token-refresh.ts` and re-exported via the `@chaty/core` channels barrel — consumed by the worker task's `apps/worker/src/jobs/channel-token-refresh.ts`. C8 real-logic deliverable: a per-row `MetaGraphError` with `.code === 190` calls `markNeedsReauth` and counts toward `needsReauth`; any other per-row error counts toward `failed`; one bad row never aborts the sweep.

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/channels/token-refresh.test.ts`:

```ts
/**
 * DB-backed tests for refreshDueTokens (SP1 §9, SHARED CONTRACT v2 C8): a
 * near-expiry connection gets a fresh encrypted token + advanced expires_at
 * from the injectable MetaGraphClient mock; a null-expiry (non-expiring) row
 * and a far-expiry row are left untouched; a Graph 190 on one due row flips
 * it to needs_reauth WITHOUT aborting the rest of the sweep. Throwaway
 * tenant, cleaned up via the tenants FK cascade — same pattern as the
 * telegram orders-topic tests.
 */
import { channelConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { MetaGraphError, type MetaGraphClient } from "./meta-graph";
import { refreshDueTokens } from "./token-refresh";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Token Refresh Test",
      slug: `tok-refresh-${suffix}`,
      publicKey: `pk_test_tokref_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function seedConnection(
  tenantId: string,
  opts: { accessToken: string; expiresAt: Date | null; externalRef: string },
): Promise<string> {
  const credentials = encryptCredential({ accessToken: opts.accessToken, phoneNumberId: "555" });
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform: "whatsapp",
        credentials,
        externalRef: opts.externalRef,
        status: "active",
        expiresAt: opts.expiresAt,
      })
      .returning({ id: channelConnections.id });
    return row!.id;
  });
}

async function readConnection(
  tenantId: string,
  id: string,
): Promise<{ credentials: string; expiresAt: Date | null; status: string }> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx
      .select({
        credentials: channelConnections.credentials,
        expiresAt: channelConnections.expiresAt,
        status: channelConnections.status,
      })
      .from(channelConnections)
      .where(eq(channelConnections.id, id));
    if (!rows[0]) throw new Error("connection vanished");
    return rows[0];
  });
}

function mockClient(
  newToken: string,
): { client: MetaGraphClient; getLongLivedToken: ReturnType<typeof vi.fn> } {
  const getLongLivedToken = vi.fn(async (_shortToken: string) => ({
    accessToken: newToken,
    expiresInSec: 5_184_000, // 60 days
  }));
  const client: MetaGraphClient = {
    exchangeCode: async () => ({ accessToken: "unused" }),
    getLongLivedToken,
    listManagedPages: async () => [],
    getPageInstagram: async () => null,
    subscribePageApp: async () => {},
    unsubscribePageApp: async () => {},
    waRegisterPhone: async () => {},
    subscribeWabaApp: async () => {},
    unsubscribeWabaApp: async () => {},
  };
  return { client, getLongLivedToken };
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("refreshDueTokens", () => {
  it("refreshes only the near-expiry row; null/far-expiry rows are untouched", async () => {
    const tenantId = await makeTenant();
    const now = new Date("2026-07-27T12:00:00Z");
    const withinMs = 24 * 60 * 60 * 1000; // 24h horizon

    const nearId = await seedConnection(tenantId, {
      accessToken: "old-near-token",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000), // 1h out — inside horizon
      externalRef: "near-phone",
    });
    const nullId = await seedConnection(tenantId, {
      accessToken: "old-null-token",
      expiresAt: null, // non-expiring — never due
      externalRef: "null-phone",
    });
    const farId = await seedConnection(tenantId, {
      accessToken: "old-far-token",
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000), // 30d out — outside horizon
      externalRef: "far-phone",
    });

    const { client, getLongLivedToken } = mockClient("fresh-long-lived-token");
    const result = await refreshDueTokens(client, now, { withinMs });

    expect(result).toEqual({ refreshed: 1, needsReauth: 0, failed: 0 });
    expect(getLongLivedToken).toHaveBeenCalledTimes(1);
    expect(getLongLivedToken).toHaveBeenCalledWith("old-near-token");

    const near = await readConnection(tenantId, nearId);
    expect(decryptCredential<{ accessToken: string }>(near.credentials).accessToken).toBe(
      "fresh-long-lived-token",
    );
    expect(near.expiresAt).not.toBeNull();
    expect(near.expiresAt!.getTime()).toBe(now.getTime() + 5_184_000 * 1000);
    expect(near.status).toBe("active");

    const nullRow = await readConnection(tenantId, nullId);
    expect(decryptCredential<{ accessToken: string }>(nullRow.credentials).accessToken).toBe(
      "old-null-token",
    );
    expect(nullRow.expiresAt).toBeNull();

    const far = await readConnection(tenantId, farId);
    expect(decryptCredential<{ accessToken: string }>(far.credentials).accessToken).toBe("old-far-token");
    expect(far.expiresAt?.getTime()).toBe(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  });

  it("a Graph 190 on one due row flips it to needs_reauth without aborting the rest of the sweep (C8)", async () => {
    const tenantId = await makeTenant();
    const now = new Date("2026-07-27T12:00:00Z");
    const withinMs = 24 * 60 * 60 * 1000;

    const badId = await seedConnection(tenantId, {
      accessToken: "revoked-token",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      externalRef: "bad-phone",
    });
    const goodId = await seedConnection(tenantId, {
      accessToken: "good-token",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      externalRef: "good-phone",
    });

    const getLongLivedToken = vi.fn(async (shortToken: string) => {
      if (shortToken === "revoked-token") {
        throw new MetaGraphError("Invalid OAuth access token", { code: 190 });
      }
      return { accessToken: "fresh-token", expiresInSec: 5_184_000 };
    });
    const client: MetaGraphClient = {
      exchangeCode: async () => ({ accessToken: "unused" }),
      getLongLivedToken,
      listManagedPages: async () => [],
      getPageInstagram: async () => null,
      subscribePageApp: async () => {},
      unsubscribePageApp: async () => {},
      waRegisterPhone: async () => {},
      subscribeWabaApp: async () => {},
      unsubscribeWabaApp: async () => {},
    };

    const result = await refreshDueTokens(client, now, { withinMs });

    expect(result).toEqual({ refreshed: 1, needsReauth: 1, failed: 0 });
    expect(getLongLivedToken).toHaveBeenCalledTimes(2);

    const bad = await readConnection(tenantId, badId);
    expect(bad.status).toBe("needs_reauth");
    // The revoked row's stored token is untouched — refresh never wrote to it.
    expect(decryptCredential<{ accessToken: string }>(bad.credentials).accessToken).toBe("revoked-token");

    const good = await readConnection(tenantId, goodId);
    expect(good.status).toBe("active");
    expect(decryptCredential<{ accessToken: string }>(good.credentials).accessToken).toBe("fresh-token");
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test channels/token-refresh.test.ts
```
Expected: FAIL — `token-refresh.ts` does not exist yet:
```
FAIL  src/channels/token-refresh.test.ts [ src/channels/token-refresh.test.ts ]
Error: Failed to resolve import "./token-refresh" from "src/channels/token-refresh.test.ts". Does the file exist?
```

- [ ] **Step 3: Implement**

Create `packages/core/src/channels/token-refresh.ts`:

```ts
/**
 * Token-refresh sweep (SP1 §5/§9, SHARED CONTRACT v2 C6/C8) — keeps
 * channel_connections' access tokens fresh so a near-expiry token never
 * silently starts failing on the next send/webhook. expires_at is nullable
 * (§5): non-expiring tokens are simply never selected — only rows with a
 * non-null expires_at at-or-before `now + withinMs` are "due". Per C6, EVERY
 * row Task 4/5's completions produce (messenger/instagram/whatsapp) is
 * written with expires_at: null — a Page token derived from the long-lived
 * FB user token does not carry its own expiry and cannot be refreshed with
 * grant_type=fb_exchange_token, and WhatsApp Embedded-Signup tokens are
 * likewise non-expiring here. This sweep therefore correctly NO-OPS for
 * every SP1 connect row by design — that is correct, not a bug. It remains
 * generic (keyed off whatever `expires_at` a row actually carries) so it
 * still serves any FUTURE channel with a genuinely refreshable token. The
 * real lifecycle mechanism for Meta/WhatsApp rows is C8 below: a Graph 190
 * (invalid/expired token) flips a row to needs_reauth so the merchant
 * reconnects — this is a real deliverable, not just a helper call.
 *
 * Mirrors the §3 rollup-style ops-exception sweep pattern used by the
 * idle-analysis/FAQ-flywheel job (packages/core/src/analysis/flywheel.ts
 * draftFaqSuggestionsDue): an ids-only cross-tenant DISCOVERY read on the
 * BYPASSRLS dispatcher role (dangerouslyCrossTenantDb) finds WHICH rows are
 * due, then every actual read/decrypt/re-encrypt/write for a discovered row
 * runs inside withTenant(tenantId) on the RLS-bound app role — the
 * dispatcher role only ever sees (id, tenant_id), never a credential.
 *
 * C8: each due row is processed in its OWN try/catch — one bad row (a
 * MetaGraphError, or any other failure) must NEVER abort the sweep for the
 * rest of the discovered rows. A MetaGraphError with `.code === 190`
 * (invalid/expired token) calls markNeedsReauth(tenantId, id) and counts
 * toward `needsReauth`; any other error counts toward `failed`.
 */
import { channelConnections, dangerouslyCrossTenantDb, withTenant } from "@chaty/db";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { markNeedsReauth } from "./connections";
import { MetaGraphError, type MetaGraphClient } from "./meta-graph";
import type { ChannelPlatform } from "./types";

/**
 * The decrypted credentials object's access-token key, per platform — mirrors
 * each adapter's own credential schema (telegram/adapter.ts: botToken;
 * whatsapp/adapter.ts: accessToken; messenger/meta.ts + instagram/index.ts:
 * pageAccessToken — the C3 shapes). Every other key in the object
 * (phoneNumberId, pageId, wabaId, igId, …) is preserved untouched across a
 * refresh. Task 9's disconnect decryptToken mirrors this same map.
 */
const TOKEN_FIELD: Record<ChannelPlatform, string> = {
  telegram: "botToken",
  whatsapp: "accessToken",
  messenger: "pageAccessToken",
  instagram: "pageAccessToken",
};

export interface RefreshDueTokensOptions {
  /** Refresh rows whose expires_at is non-null and <= now + withinMs. */
  withinMs: number;
}

/** C8 — exactly these three fields; Task 7's worker handler logs all three. */
export interface RefreshDueTokensResult {
  /** Due rows whose token was refreshed and persisted. */
  refreshed: number;
  /** Due rows flipped to needs_reauth after a Graph 190 (invalid/expired token). */
  needsReauth: number;
  /** Due rows that failed for any other reason — never aborts the sweep. */
  failed: number;
}

/**
 * Refresh every channel_connections row, across ALL tenants, whose
 * expires_at is non-null and falls at-or-before `now + withinMs`. For each
 * due row: re-read it under withTenant (RLS), decrypt its credentials,
 * exchange its CURRENT token via client.getLongLivedToken, re-encrypt the
 * credentials object with the new token in the same field (every other key
 * preserved), and advance expires_at from `now` by the client's reported
 * expiresInSec — or clear it to null when the client reports no further
 * expiry (the token is now effectively non-expiring). C8: a per-row failure
 * never aborts the sweep — see module doc.
 */
export async function refreshDueTokens(
  client: MetaGraphClient,
  now: Date,
  options: RefreshDueTokensOptions,
): Promise<RefreshDueTokensResult> {
  const cutoff = new Date(now.getTime() + options.withinMs);
  const { and, eq, isNotNull, lte } = drizzleOperators();

  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids only,
  // dispatcher (BYPASSRLS) role. No credentials are read on this handle.
  const due = await dangerouslyCrossTenantDb()
    .select({ id: channelConnections.id, tenantId: channelConnections.tenantId })
    .from(channelConnections)
    .where(and(isNotNull(channelConnections.expiresAt), lte(channelConnections.expiresAt, cutoff)));

  let refreshed = 0;
  let needsReauth = 0;
  let failed = 0;

  for (const discovered of due) {
    try {
      await withTenant(discovered.tenantId, async (tx) => {
        const rows = await tx
          .select({ platform: channelConnections.platform, credentials: channelConnections.credentials })
          .from(channelConnections)
          .where(
            and(
              eq(channelConnections.id, discovered.id),
              eq(channelConnections.tenantId, discovered.tenantId),
            ),
          )
          .limit(1);
        const row = rows[0];
        // Vanished between discovery and refresh (disconnected concurrently) — skip.
        if (!row) return;

        const field = TOKEN_FIELD[row.platform as ChannelPlatform] ?? "accessToken";
        const creds = decryptCredential<Record<string, unknown>>(row.credentials);
        const currentToken = creds[field];
        if (typeof currentToken !== "string" || currentToken.length === 0) {
          throw new Error(
            `refreshDueTokens: connection ${discovered.id} (${row.platform}) has no string "${field}" credential to refresh`,
          );
        }

        const next = await client.getLongLivedToken(currentToken);
        const newExpiresAt =
          next.expiresInSec !== undefined ? new Date(now.getTime() + next.expiresInSec * 1000) : null;
        const newCredentials = encryptCredential({ ...creds, [field]: next.accessToken });

        await tx
          .update(channelConnections)
          .set({ credentials: newCredentials, expiresAt: newExpiresAt })
          .where(
            and(
              eq(channelConnections.id, discovered.id),
              eq(channelConnections.tenantId, discovered.tenantId),
            ),
          );
        refreshed++;
      });
    } catch (err) {
      // C8: one bad row must never abort the sweep. A Graph 190 means the
      // stored token is invalid/expired — the merchant must reconnect, so
      // flip the row rather than retrying it forever on every future sweep.
      if (err instanceof MetaGraphError && err.code === 190) {
        await markNeedsReauth(discovered.tenantId, discovered.id);
        needsReauth++;
      } else {
        failed++;
      }
    }
  }

  return { refreshed, needsReauth, failed };
}
```

Edit `packages/core/src/channels/index.ts` — append the barrel export after the file's LAST export line at the point this task runs (`export * from "./whatsapp/index";` — anchor on this literal text; do not assume a specific line number, since Tasks 2/3/4 each inserted a named-export block earlier in the file first, shifting it from its original line 46):

```diff
 export * from "./whatsapp/index";
+export * from "./token-refresh";
```

- [ ] **Step 4: Run it, expect PASS**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test channels/token-refresh.test.ts
```
Expected:
```
✓ src/channels/token-refresh.test.ts (2)
  ✓ refreshDueTokens > refreshes only the near-expiry row; null/far-expiry rows are untouched
  ✓ refreshDueTokens > a Graph 190 on one due row flips it to needs_reauth without aborting the rest of the sweep (C8)

Test Files  1 passed (1)
     Tests  2 passed (2)
```

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/token-refresh.ts packages/core/src/channels/token-refresh.test.ts packages/core/src/channels/index.ts
git commit -m "feat(core): add channel token-refresh sweep (refreshDueTokens)"
```

---

### Task 7: Worker `channel_token_refresh` daily sweep queue

**Files:**
- Create `apps/worker/src/jobs/channel-token-refresh.ts`
- Create `apps/worker/src/jobs/channel-token-refresh.test.ts`
- Modify `apps/worker/src/jobs/types.ts:20-33` (add `channelTokenRefresh` to `QUEUES`) and append after `apps/worker/src/jobs/types.ts:261` (new payload schema)
- Modify `apps/worker/src/jobs/registry.ts:11-12` (import) and `apps/worker/src/jobs/registry.ts:86-87` (registry array entry)
- Modify `apps/worker/src/index.ts:27-28` (cron import), `apps/worker/src/index.ts:41-42` (payload-type import), `apps/worker/src/index.ts:269-270` (schedule block), `apps/worker/src/index.ts:287-288` (health-log schedules array)

**Interfaces:**
Consumes (Task 6 + Task 3, both re-exported from `@chaty/core`):
- `refreshDueTokens(client: MetaGraphClient, now: Date, opts: { withinMs: number }): Promise<{ refreshed: number; needsReauth: number; failed: number }>` (Task 6, `packages/core/src/channels/token-refresh.ts` — C8: exactly these three fields, no `checked`)
- `MetaGraphClient` (type) + `HttpMetaGraphClient` (class, ctor `{ appId: string; appSecret: string; graphVersion?: string; fetchImpl?: typeof fetch }`) — the SP1-Connect port from `packages/core/src/channels/meta-graph.ts` (Task 3), distinct from `messenger/meta.ts`'s send-only `MetaGraphClient`; Task 3 already resolved the barrel name collision with a targeted named re-export (C1, same idiom already used for `./store` in `packages/core/src/channels/index.ts:16-28`), so both names are importable from `@chaty/core` unambiguously.
- `defineQueue` from `apps/worker/src/jobs/define.js` (existing)

Produces (for later tasks / the admin "Refresh now" button):
- `apps/worker/src/jobs/types.ts`: `QUEUES.channelTokenRefresh = "channel_token_refresh"`, `channelTokenRefreshPayloadSchema`, `type ChannelTokenRefreshPayload = { trigger: "nightly-sweep" | "manual" }`
- `apps/worker/src/jobs/channel-token-refresh.ts`: `CHANNEL_TOKEN_REFRESH_CRON = "45 4 * * *"`, `CHANNEL_TOKEN_REFRESH_WITHIN_MS = 604800000`, `channelTokenRefreshQueue: QueueDefinition`, `enqueueChannelTokenRefreshSweep(boss: PgBoss): Promise<string | null>`

- [ ] **Step 1: Write the failing test**

Create `apps/worker/src/jobs/channel-token-refresh.test.ts`:

```ts
/**
 * Channel token-refresh sweep wiring tests (SP1 Connect design §10). DB-free:
 * @chaty/core's refreshDueTokens + HttpMetaGraphClient are mocked, so this
 * pins the WORKER contract — the cron constant, the payload schema, the
 * queue's retry/concurrency/singleton config, that the handler builds a real
 * client and invokes the sweep exactly once per job with the 7-day window,
 * that a bad payload never sweeps, and that a missing Meta app credential
 * no-ops instead of crashing (dormant pre-launch state, design doc §11). The
 * refresh BEHAVIOUR itself (which rows qualify, needs_reauth on failure) is a
 * DB property covered by the core channels suite; here we only prove wiring.
 */
import type { Job } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refreshDueTokens, HttpMetaGraphClient } = vi.hoisted(() => ({
  refreshDueTokens: vi.fn(),
  HttpMetaGraphClient: vi.fn().mockImplementation((opts: unknown) => ({ __opts: opts })),
}));
vi.mock("@chaty/core", () => ({ refreshDueTokens, HttpMetaGraphClient }));

import {
  CHANNEL_TOKEN_REFRESH_CRON,
  CHANNEL_TOKEN_REFRESH_WITHIN_MS,
  channelTokenRefreshQueue,
} from "./channel-token-refresh.js";
import { DEAD_LETTER_QUEUE, QUEUES, channelTokenRefreshPayloadSchema } from "./types.js";

function fakeJob(data: unknown): Job<unknown> {
  return {
    id: "c4a4c4a4-0000-4000-8000-000000000001",
    name: "test",
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

beforeEach(() => {
  refreshDueTokens.mockReset();
  refreshDueTokens.mockResolvedValue({ refreshed: 2, needsReauth: 1, failed: 0 });
  HttpMetaGraphClient.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("channelTokenRefreshPayloadSchema", () => {
  it("defaults trigger to nightly-sweep for empty scheduled payloads", () => {
    expect(channelTokenRefreshPayloadSchema.parse({})).toEqual({ trigger: "nightly-sweep" });
    expect(channelTokenRefreshPayloadSchema.parse({ trigger: "manual" })).toEqual({
      trigger: "manual",
    });
  });

  it("rejects an unknown trigger and unknown keys (strict)", () => {
    expect(channelTokenRefreshPayloadSchema.safeParse({ trigger: "bogus" }).success).toBe(false);
    expect(
      channelTokenRefreshPayloadSchema.safeParse({ trigger: "nightly-sweep", extra: 1 }).success,
    ).toBe(false);
  });
});

describe("channelTokenRefreshQueue", () => {
  it("exposes the daily cron, the 7-day refresh window, and singleton retry config", () => {
    expect(CHANNEL_TOKEN_REFRESH_CRON).toBe("45 4 * * *");
    expect(CHANNEL_TOKEN_REFRESH_WITHIN_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(channelTokenRefreshQueue.name).toBe(QUEUES.channelTokenRefresh);
    expect(channelTokenRefreshQueue.workOptions.localConcurrency).toBe(1);
    expect(channelTokenRefreshQueue.queueOptions.policy).toBe("singleton");
    // SPEC §14.5 retry policy still applies (shared via defineQueue).
    expect(channelTokenRefreshQueue.queueOptions.retryLimit).toBe(5);
    expect(channelTokenRefreshQueue.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
  });

  it("skips the sweep when META_APP_ID/META_APP_SECRET are unset (dormant pre-launch)", async () => {
    await channelTokenRefreshQueue.handler([fakeJob({})]);
    expect(HttpMetaGraphClient).not.toHaveBeenCalled();
    expect(refreshDueTokens).not.toHaveBeenCalled();
  });

  it("builds a real client and refreshes due tokens exactly once per job when credentials exist", async () => {
    vi.stubEnv("META_APP_ID", "test-app-id");
    vi.stubEnv("META_APP_SECRET", "test-app-secret");

    await channelTokenRefreshQueue.handler([fakeJob({})]); // {} → trigger defaults to nightly-sweep

    expect(HttpMetaGraphClient).toHaveBeenCalledTimes(1);
    expect(HttpMetaGraphClient).toHaveBeenCalledWith({
      appId: "test-app-id",
      appSecret: "test-app-secret",
      graphVersion: undefined,
    });
    expect(refreshDueTokens).toHaveBeenCalledTimes(1);
    const [client, now, opts] = refreshDueTokens.mock.calls[0]!;
    expect(client).toBe(HttpMetaGraphClient.mock.results[0]?.value);
    expect(now).toBeInstanceOf(Date);
    expect(opts).toEqual({ withinMs: CHANNEL_TOKEN_REFRESH_WITHIN_MS });
  });

  it("validates the payload before sweeping — a bad trigger never builds a client or refreshes", async () => {
    vi.stubEnv("META_APP_ID", "test-app-id");
    vi.stubEnv("META_APP_SECRET", "test-app-secret");

    await expect(
      channelTokenRefreshQueue.handler([fakeJob({ trigger: "nope" })]),
    ).rejects.toThrow(/invalid payload/);
    expect(HttpMetaGraphClient).not.toHaveBeenCalled();
    expect(refreshDueTokens).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/worker test channel-token-refresh.test.ts
```

Expected: fails to resolve — `Error: Cannot find module './channel-token-refresh.js'` (the file doesn't exist yet) and/or `SyntaxError: The requested module './types.js' does not provide an export named 'channelTokenRefreshPayloadSchema'` once the module exists but `types.ts` hasn't been edited.

- [ ] **Step 3: Implement**

**3a. `apps/worker/src/jobs/types.ts`** — add the queue name (edit lines 20-33):

```ts
export const QUEUES = {
  ingest: "ingest",
  sync: "sync",
  webhook: "webhook",
  analysis: "analysis",
  rollup: "rollup",
  allowance: "allowance",
  retention: "retention",
  faqSuggestion: "faq_suggestion",
  expiry: "expiry",
  tenantDaily: "tenant_daily",
  helpcenterHolding: "helpcenter_holding",
  catalogTranslate: "catalog_translate",
  channelTokenRefresh: "channel_token_refresh",
} as const;
```

Append after line 261 (end of file), a new payload schema block:

```ts

/**
 * channel_token_refresh — SP1 Connect design §10 daily token-refresh sweep. A
 * single scheduled marker; the handler calls @chaty/core refreshDueTokens()
 * with a real MetaGraphClient (built from META_APP_ID/META_APP_SECRET), which
 * discovers channel_connections rows whose expires_at falls within the next 7
 * days (cross-tenant, ids + expires_at only — the §3 rollup-style read) and,
 * inside each row's own withTenant(), mints and re-encrypts a fresh token or
 * flags a revoked one needs_reauth. No-ops cleanly when the Meta app
 * credentials are unset (dormant pre-launch, design doc §11). `trigger`
 * distinguishes the scheduled run from an ad-hoc manual one; scheduled jobs
 * may arrive with an empty payload, hence the default.
 */
export const channelTokenRefreshPayloadSchema = z.strictObject({
  trigger: z.enum(["nightly-sweep", "manual"]).default("nightly-sweep"),
});
export type ChannelTokenRefreshPayload = z.output<typeof channelTokenRefreshPayloadSchema>;
```

**3b. Create `apps/worker/src/jobs/channel-token-refresh.ts`:**

```ts
/**
 * channel_token_refresh queue — SP1 Connect (design doc §10 token lifecycle):
 * the DAILY sweep that keeps per-tenant Meta/WhatsApp channel_connections
 * tokens alive before they expire.
 *
 * expires_at is nullable (design doc §5, C6): EVERY messenger/instagram/
 * whatsapp row this SP1 connect flow writes has expires_at: null (a Page
 * token derived from the long-lived FB user token does not carry its own
 * expiry; WhatsApp Embedded-Signup tokens are likewise non-expiring here) —
 * so in practice this sweep no-ops for all of them by design, every run.
 * needs_reauth (below) is the real lifecycle signal for these rows, not this
 * refresh-by-expiry loop. The sweep stays generic (it only acts on whatever
 * expires_at a row actually carries) so it still serves any future channel
 * with a genuinely refreshable token. @chaty/core's refreshDueTokens():
 *   - reads every channel_connections row (cross-tenant, ids + expires_at
 *     only — the §3 rollup-style read) whose expires_at is non-null and
 *     falls within the next CHANNEL_TOKEN_REFRESH_WITHIN_MS,
 *   - inside that row's own withTenant() and its own try/catch (C8 — one bad
 *     row never aborts the sweep), calls the injected MetaGraphClient to mint
 *     a fresh long-lived token and re-encrypt + upsert it, or on a
 *     revoked/invalid token (Graph error 190) calls markNeedsReauth() so the
 *     admin surfaces "Reconnect" instead of a silently-failing send.
 *
 * The real Graph HTTP client needs META_APP_ID + META_APP_SECRET (design doc
 * §8, founder inputs). Until the founder provisions the Meta app those are
 * unset — the sweep no-ops cleanly (same DORMANT convention as
 * messenger/meta.ts's metaAppSecret()) rather than dead-lettering daily.
 *
 * A DEDICATED queue (concurrency 1, singleton) keeps this off the
 * reconciliation/retention/allowance/sync/ingest lanes, matching
 * retention.ts/allowance.ts: self-contained, no fan-out enqueuer.
 *
 * INTEGRATOR: registered in src/index.ts (this task) — see the schedule block.
 */
import { HttpMetaGraphClient, refreshDueTokens, type MetaGraphClient } from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import {
  QUEUES,
  channelTokenRefreshPayloadSchema,
  type ChannelTokenRefreshPayload,
} from "./types.js";

/** Act on rows whose expires_at falls within the next 7 days (design doc §10). */
export const CHANNEL_TOKEN_REFRESH_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

/** Daily at 04:45 UTC — after the 04:15 catalog-translate reconcile. */
export const CHANNEL_TOKEN_REFRESH_CRON = "45 4 * * *";

/**
 * META_APP_ID + META_APP_SECRET straight from env (not requireEnv): unset is a
 * valid pre-launch state (dormant, design doc §11 risk note "a founder/ops
 * dependency, not a code blocker"), not a crash.
 */
function metaAppCredentials(
  env: Record<string, string | undefined> = process.env,
): { appId: string; appSecret: string; graphVersion: string | undefined } | null {
  const appId = env.META_APP_ID?.trim();
  const appSecret = env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) return null;
  return { appId, appSecret, graphVersion: env.META_GRAPH_VERSION?.trim() || undefined };
}

export const channelTokenRefreshQueue = defineQueue({
  name: QUEUES.channelTokenRefresh,
  payload: channelTokenRefreshPayloadSchema,
  // Serial: one sweep at a time avoids two runs refreshing (and re-encrypting)
  // the same row concurrently.
  concurrency: 1,
  // Singleton (like retention/allowance): at most one refresh sweep active
  // cluster-wide, so an overlapping manual trigger queues behind the scheduled run.
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("channel token-refresh sweep started (SP1 Connect design §10)", {
      queue: QUEUES.channelTokenRefresh,
      jobId: job.id,
      trigger: payload.trigger,
    });

    const creds = metaAppCredentials();
    if (!creds) {
      log.info(
        "channel token-refresh sweep skipped — META_APP_ID/META_APP_SECRET unset (dormant)",
        { queue: QUEUES.channelTokenRefresh, jobId: job.id },
      );
      return;
    }

    const client: MetaGraphClient = new HttpMetaGraphClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      graphVersion: creds.graphVersion,
    });
    const result = await refreshDueTokens(client, new Date(), {
      withinMs: CHANNEL_TOKEN_REFRESH_WITHIN_MS,
    });

    log.info("channel token-refresh sweep complete", {
      queue: QUEUES.channelTokenRefresh,
      jobId: job.id,
      trigger: payload.trigger,
      refreshed: result.refreshed,
      needsReauth: result.needsReauth,
      failed: result.failed,
    });
  },
});

/**
 * Manual trigger (alongside the daily cron): refresh any due tokens right now
 * — e.g. right after the founder rotates META_APP_SECRET. Returns the job id,
 * or null when the singleton policy suppressed a duplicate.
 */
export async function enqueueChannelTokenRefreshSweep(boss: PgBoss): Promise<string | null> {
  return boss.send(
    QUEUES.channelTokenRefresh,
    { trigger: "manual" } satisfies ChannelTokenRefreshPayload,
  );
}
```

**3c. `apps/worker/src/jobs/registry.ts`** — add the import (insert between lines 11 and 12):

```ts
import { catalogTranslateQueue } from "./catalog-translate.js";
import { channelTokenRefreshQueue } from "./channel-token-refresh.js";
import type { QueueDefinition } from "./define.js";
```

Add the registry entry (insert between lines 86 and 87):

```ts
  catalogTranslateQueue, // concurrency 2 — SPEC §5 catalog machine-translation
  channelTokenRefreshQueue, // concurrency 1 — SP1 Connect design §10 daily token-refresh sweep
];
```

**3d. `apps/worker/src/index.ts`** — add the cron import (insert between lines 27 and 28):

```ts
import { CATALOG_TRANSLATE_CRON } from "./jobs/catalog-translate.js";
import { CHANNEL_TOKEN_REFRESH_CRON } from "./jobs/channel-token-refresh.js";
import { EXPIRY_SWEEP_CRON } from "./jobs/expiry.js";
```

Add the payload-type import (insert between lines 41 and 42, inside the existing `from "./jobs/types.js"` import):

```ts
  type CatalogTranslatePayload,
  type ChannelTokenRefreshPayload,
  type ExpiryPayload,
```

Add the schedule block (insert between lines 269 and 271, right after the catalog-translate schedule and before `log.info("chaty worker up", {`):

```ts
  // Daily channel-connection token-refresh sweep (SP1 Connect design §10) at
  // 04:45 UTC, after the 04:15 catalog-translate reconcile: refreshDueTokens()
  // (@chaty/core) refreshes channel_connections rows whose expires_at falls
  // within the next 7 days via the injectable MetaGraphClient, and flips a
  // revoked/invalid token to needs_reauth. Self-contained (no fan-out
  // enqueuer) — same shape as retention/allowance. No-ops cleanly pre-launch
  // when META_APP_ID/META_APP_SECRET are unset.
  await boss.schedule(
    QUEUES.channelTokenRefresh,
    CHANNEL_TOKEN_REFRESH_CRON,
    { trigger: "nightly-sweep" } satisfies ChannelTokenRefreshPayload,
    { tz: "UTC" },
  );

```

Add the schedules health-log entry (insert between lines 287 and 288):

```ts
      { queue: QUEUES.catalogTranslate, cron: CATALOG_TRANSLATE_CRON, tz: "UTC" },
      { queue: QUEUES.channelTokenRefresh, cron: CHANNEL_TOKEN_REFRESH_CRON, tz: "UTC" },
    ],
```

- [ ] **Step 4: Run it, expect PASS**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/worker test channel-token-refresh.test.ts
```

Expected: all `describe` blocks pass (`channelTokenRefreshPayloadSchema` × 2, `channelTokenRefreshQueue` × 4 — cron/config, skip-when-unset, build-client-and-refresh, invalid-payload).

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm --filter @chaty/worker typecheck
```

```bash
git add apps/worker/src/jobs/channel-token-refresh.ts apps/worker/src/jobs/channel-token-refresh.test.ts apps/worker/src/jobs/types.ts apps/worker/src/jobs/registry.ts apps/worker/src/index.ts
git commit -m "feat(worker): add SP1 Connect channel-token-refresh daily sweep queue"
```

---

### Task 8: Web connect route (`/api/admin/channels/meta/connect`) + the `maxChannels` lockout fix
**Files:**
- Create: `apps/web/src/app/api/admin/channels/meta/connect/_lib.ts`
- Create: `apps/web/src/app/api/admin/channels/meta/connect/route.ts`
- Test (Create): `apps/web/src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts`
- Modify: `packages/core/src/plans/entitlements.ts:14-15` (import) and `:191-197` (the `countChannels` bug fix — verified current content read below)

**Interfaces:**

Consumes — from `@chaty/core`, shipped by earlier tasks per SHARED CONTRACT v2 (file paths/shapes as specified there; verify against their actual committed source at integration time, since Task 8 cannot see that code yet):
- `interface MetaGraphClient { exchangeCode(code): Promise<{accessToken; expiresInSec?}>; getLongLivedToken(shortToken): Promise<{accessToken; expiresInSec?}>; listManagedPages(userToken): Promise<{pageId; name; pageAccessToken}[]>; getPageInstagram(pageId, pageToken): Promise<{igId} | null>; subscribePageApp(pageId, pageToken): Promise<void>; unsubscribePageApp(...): Promise<void>; waRegisterPhone(phoneNumberId, token, pin): Promise<void>; subscribeWabaApp(wabaId, token): Promise<void>; unsubscribeWabaApp(...): Promise<void>; }` + `class HttpMetaGraphClient implements MetaGraphClient` constructed as `new HttpMetaGraphClient({appId, appSecret, graphVersion})` — `packages/core/src/channels/meta-graph.ts` (Task 3, C1)
- `interface ConnectedEndpoint { platform: "messenger"|"instagram"|"whatsapp"; externalRef: string; credentials: Record<string,unknown>; expiresAt: Date | null; metadata: Record<string,unknown>; status: "active"|"failed" }` — `packages/core/src/channels/connections.ts` (Task 2, C4). ONE type for both completions below — no separate narrower row type.
- `completeMetaConnect(client: MetaGraphClient, params: {code: string; platformGroup: "meta"}): Promise<ConnectedEndpoint[]>` — `packages/core/src/channels/meta-connect.ts` (Task 4)
- `completeWhatsAppConnect(client: MetaGraphClient, params: {code: string; wabaId: string; phoneNumberId: string}): Promise<ConnectedEndpoint>` (same row type, singular) — `packages/core/src/channels/whatsapp/signup.ts` (Task 5)
- `upsertChannelConnection(tenantId: string, endpoint: ConnectedEndpoint): Promise<string>` (C5 — returns the bare id string, NEVER `{id}`) and `activeConnectionCount(tenantId: string): Promise<number>` — `packages/core/src/channels/connections.ts` (Task 2)
- `type ChannelPlatform = "telegram" | "whatsapp" | "messenger" | "instagram"` — `packages/core/src/channels/types.ts` (existing, verified)

Consumes — existing, verified in this task:
- `requireTenant(): Promise<TenantContext>` — `apps/web/src/lib/guard.ts:97`
- `requireWithinLimit(tenantId: string, limitKey: PlanLimitKey, counter?: LimitCounter): Promise<void>` — `apps/web/src/lib/entitlements.ts:153`
- `planLimitBlock(tenantId: string, limitKey: PlanLimitKey, counter?: LimitCounter): Promise<PlanBlock | null>` — `apps/web/src/lib/entitlements.ts:104`
- `withRouteErrors(fn: () => Promise<Response>): Promise<Response>` — `apps/web/src/app/api/admin/channels/http.ts:11`
- `countChannels(tenantId: string): Promise<number>` — `packages/core/src/plans/entitlements.ts:195` (fixed by this task; already re-exported via `@chaty/core` → `packages/core/src/plans/index.ts:18`)

Produces (for later tasks — disconnect/unsubscribe wiring, worker refresh, UI):
- `POST /api/admin/channels/meta/connect` → 201 `{items: {id: string; platform: ChannelPlatform; externalRef: string; status: string}[]}` (C11 — `items`, not `connections`, matching Task 9's `connectMeta()` client and the sibling `getChannels()`/`disconnectChannel` envelope convention); 400/502 `{error, message}` on a completion failure; 402 `plan_limit` (shared `PlanBlock` shape) on quota.
- `persistMetaConnect(tenantId: string, raw: unknown, deps: {client: MetaGraphClient}): Promise<MetaConnectResult>`, `metaConnectBodySchema` — `apps/web/src/app/api/admin/channels/meta/connect/_lib.ts`. (No separate `statusForRow` — per-row status is already decided by the completion functions themselves, C7, and simply passed through.)
- Fixed `countChannels` — every existing call site (`apps/web/src/app/api/admin/channels/route.ts:52`, `apps/web/src/app/api/admin/plan/_lib.ts:115`) now excludes `disabled`/`failed` with zero code change at those call sites.

**Note (scope boundary, not a placeholder):** creating this route makes `tests/isolation/http.test.ts`'s route-inventory guard fail (`POST /api/admin/channels/meta/connect` becomes an uncovered admin endpoint) until it is added to `COVERED_ENDPOINTS` there. That suite boots a full dev server (~150s) and is intentionally **out of** this task's `pnpm --filter @chaty/web` TDD loop — it must be registered before merge (batch it with the disconnect-route task, which touches the same file): add `{ method: "POST", route: "/api/admin/channels/meta/connect", probePath: () => "/api/admin/channels/meta/connect" }` to `COVERED_ENDPOINTS` in `tests/isolation/http.test.ts` (next to the existing channels entries at line 321), then run `pnpm test:isolation`.

---

- [ ] **Step 1: Write the failing test**

```ts
// apps/web/src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts
/**
 * POST /api/admin/channels/meta/connect service tests (SP1 — design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md,
 * SHARED CONTRACT v2 C4/C5/C7/C11) against a live DB with throwaway tenants.
 * Proves the contract the thin route.ts rides over:
 *   - a successful Meta (Messenger/IG) completion persists TWO encrypted rows
 *     sharing the Page token, both `active`, credentials shaped per C3
 *     (pageId/pageAccessToken — NOT a generic accessToken field);
 *   - a total completion failure (bad code) persists NOTHING and surfaces
 *     `{ok:false}` for route.ts to map to 400/502;
 *   - a successful WhatsApp completion persists ONE `whatsapp` row keyed on
 *     phone_number_id;
 *   - tenant isolation: a persisted row is invisible under another tenant's
 *     RLS context;
 *   - the `maxChannels` lockout regression: countChannels (now
 *     activeConnectionCount under the hood) excludes disabled/failed rows — a
 *     tenant sitting at the cap with only a disabled/failed row is NOT
 *     blocked, where the pre-SP1 countChannels wrongly blocked it forever.
 * Per-row failure isolation itself (C7 — one Page fails, the other still
 * persists active) is unit-tested directly against completeMetaConnect in
 * Task 4; this suite only proves persistMetaConnect passes each
 * ConnectedEndpoint's own `.status` straight through to the DB row.
 *
 * The session-auth guard (requireTenant) is the shared guard wired identically
 * on every /api/admin/* route — out of this service's scope exactly like the
 * sibling telegram-groups/channels suites (see their file-header comments) —
 * proven by the generic 401 sweep + route-inventory guard in
 * tests/isolation/http.test.ts once this route is added to COVERED_ENDPOINTS.
 *
 * DB-backed because RLS + the encrypted-at-rest column are DB properties, not
 * mockable. Each test provisions its own tenant; torn down via the tenants FK
 * cascade in afterAll.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  channelConnections,
  closePools,
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import {
  countChannels,
  decryptCredential,
  drizzleOperators,
  encryptCredential,
  type MetaGraphClient,
} from "@chaty/core";
import { planLimitBlock } from "../../../../../../lib/entitlements";
import { metaConnectBodySchema, persistMetaConnect } from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb()
    .insert(userTable)
    .values({ id, name: `MC ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `MC ${suffix}`, slug: `mc-test-${suffix}`, publicKey: `pk_test_mc_${suffix}`, settings: {} })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  const userId = await createUser();
  await withTenant(tenantId, (tx) => tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }));
  return tenantId;
}

/** Directly insert a channel_connections row, bypassing persistMetaConnect (for the count regression). */
async function seedConnection(
  tenantId: string,
  platform: string,
  externalRef: string,
  status: string,
): Promise<void> {
  await withTenant(tenantId, (tx) =>
    tx.insert(channelConnections).values({
      tenantId,
      platform,
      credentials: encryptCredential({ seed: true }),
      externalRef,
      status,
    }),
  );
}

/** A mock MetaGraphClient — no network. One granted Page with a linked IG account. */
function mockMetaGraphClient(overrides: Partial<MetaGraphClient> = {}): MetaGraphClient {
  return {
    exchangeCode: async () => ({ accessToken: "user-token", expiresInSec: 5_184_000 }),
    getLongLivedToken: async () => ({ accessToken: "long-lived-user-token", expiresInSec: 5_184_000 }),
    listManagedPages: async () => [{ pageId: "pg_1", name: "Test Page", pageAccessToken: "page-token-1" }],
    getPageInstagram: async () => ({ igId: "ig_1" }),
    subscribePageApp: async () => {},
    unsubscribePageApp: async () => {},
    waRegisterPhone: async () => {},
    subscribeWabaApp: async () => {},
    unsubscribeWabaApp: async () => {},
    ...overrides,
  };
}

/** Read back the raw (still-encrypted) rows for `tenantId`. */
async function rawRows(
  tenantId: string,
): Promise<{ platform: string; externalRef: string | null; status: string; credentials: string }[]> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx
      .select({
        platform: channelConnections.platform,
        externalRef: channelConnections.externalRef,
        status: channelConnections.status,
        credentials: channelConnections.credentials,
      })
      .from(channelConnections)
      .where(eq(channelConnections.tenantId, tenantId));
    return rows as { platform: string; externalRef: string | null; status: string; credentials: string }[];
  });
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await closePools();
});

describe("metaConnectBodySchema", () => {
  it("requires wabaId+phoneNumberId for whatsapp but not for meta", () => {
    expect(metaConnectBodySchema.safeParse({ platformGroup: "meta", code: "abc" }).success).toBe(true);
    expect(metaConnectBodySchema.safeParse({ platformGroup: "whatsapp", code: "abc" }).success).toBe(false);
    expect(
      metaConnectBodySchema.safeParse({
        platformGroup: "whatsapp",
        code: "abc",
        wabaId: "waba_1",
        phoneNumberId: "phone_1",
      }).success,
    ).toBe(true);
  });
});

describe("meta connect — Messenger + Instagram fan-out", () => {
  it("persists messenger + instagram rows sharing the Page token, both active, credentials shaped per C3", async () => {
    const tenantId = await createTenant();
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "signup-code-1" }, { client });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toHaveLength(2);
    const messenger = result.connections.find((c) => c.platform === "messenger");
    const instagram = result.connections.find((c) => c.platform === "instagram");
    expect(messenger).toMatchObject({ externalRef: "pg_1", status: "active" });
    expect(instagram).toMatchObject({ externalRef: "ig_1", status: "active" });

    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // C3: messenger/instagram credentials decrypt to pageAccessToken, NEVER
      // a generic accessToken field.
      expect(decryptCredential<{ pageAccessToken?: string }>(row.credentials)).toMatchObject({
        pageAccessToken: "page-token-1",
      });
    }
  });

  it("a total completion failure (bad code) persists nothing and returns ok:false", async () => {
    const tenantId = await createTenant();
    const client = mockMetaGraphClient({
      exchangeCode: async () => {
        throw new Error("invalid_code");
      },
    });
    const result = await persistMetaConnect(tenantId, { platformGroup: "meta", code: "bad-code" }, { client });
    expect(result).toMatchObject({ ok: false, error: "invalid_code" });
    expect(await rawRows(tenantId)).toHaveLength(0);
  });
});

describe("whatsapp connect — one row keyed on phone_number_id", () => {
  it("persists a single whatsapp row, encrypted, active", async () => {
    const tenantId = await createTenant();
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(
      tenantId,
      { platformGroup: "whatsapp", code: "wa-code-1", wabaId: "waba_1", phoneNumberId: "phone_1" },
      { client },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.connections).toEqual([
      { id: result.connections[0]!.id, platform: "whatsapp", externalRef: "phone_1", status: "active" },
    ]);
    const rows = await rawRows(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.platform).toBe("whatsapp");
    expect(rows[0]!.externalRef).toBe("phone_1");
  });
});

describe("tenant isolation", () => {
  it("a persisted row is invisible under another tenant's RLS context", async () => {
    const tenantA = await createTenant();
    const tenantB = await createTenant();
    const client = mockMetaGraphClient();
    const result = await persistMetaConnect(
      tenantA,
      { platformGroup: "whatsapp", code: "wa-iso", wabaId: "waba_iso", phoneNumberId: "phone_iso" },
      { client },
    );
    expect(result.ok).toBe(true);

    expect(await rawRows(tenantB)).toHaveLength(0);
    expect(await rawRows(tenantA)).toHaveLength(1);
  });
});

describe("countChannels / activeConnectionCount — the maxChannels lockout regression", () => {
  it("a DISABLED row does NOT count — the live lockout-bug regression", async () => {
    const tenantId = await createTenant();
    await seedConnection(tenantId, "telegram", "bot_disabled", "disabled");
    expect(await countChannels(tenantId)).toBe(0);
    const block = await planLimitBlock(tenantId, "maxChannels", countChannels);
    expect(block, "a disabled row must not occupy the trial plan's 1-channel cap").toBeNull();
  });

  it("a FAILED row does NOT count either", async () => {
    const tenantId = await createTenant();
    await seedConnection(tenantId, "whatsapp", "wa_failed", "failed");
    expect(await countChannels(tenantId)).toBe(0);
  });

  it("an ACTIVE row DOES count and blocks a create at the trial cap (maxChannels=1)", async () => {
    const tenantId = await createTenant();
    await seedConnection(tenantId, "telegram", "bot_active", "active");
    expect(await countChannels(tenantId)).toBe(1);
    const block = await planLimitBlock(tenantId, "maxChannels", countChannels);
    expect(block).not.toBeNull();
    expect(block?.limitKey).toBe("maxChannels");
    expect(block?.current).toBe(1);
    expect(block?.limit).toBe(1);
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts
```
Expected: the whole file fails at collection — `./_lib` does not exist yet:
```
FAIL src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts
Error: Failed to resolve import "./_lib" from "src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts". Does the file exist?
Test Files  1 failed (1)
```

- [ ] **Step 3: Implement**

```ts
// apps/web/src/app/api/admin/channels/meta/connect/_lib.ts
/**
 * Server-side service for POST /api/admin/channels/meta/connect (SP1 —
 * Embedded Signup completion, design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4/§6,
 * SHARED CONTRACT v2 C4/C5/C7/C11).
 * Not a route file — holds the tenant-scoped logic route.ts rides over, and is
 * the unit under test in meta-connect-route.test.ts (so it must NOT import the
 * `@/lib/guard` / `@/lib/entitlements` path aliases the vitest runner doesn't
 * resolve — same posture as the sibling `../../_lib.ts`).
 *
 * What it owns: validating the client SDK's `{platformGroup, code, wabaId?,
 * phoneNumberId?}` body, dispatching to the injected-client @chaty/core
 * completion (completeMetaConnect for Messenger/IG, completeWhatsAppConnect
 * for WhatsApp — both PURE, no DB), and persisting every returned
 * ConnectedEndpoint via upsertChannelConnection (encrypted, withTenant,
 * atomic). Each ConnectedEndpoint ALREADY carries its own per-row `.status`
 * ("active" or "failed") decided by the completion function itself — C7's
 * "partial-subscribe → per-row status" (design §9) is implemented THERE (one
 * Page's subscribed_apps failure doesn't discard a sibling Page's success),
 * not re-derived here. This module just persists whatever status/credentials/
 * metadata each row already carries. A TOTAL completion failure (bad/expired
 * code, Graph rejects the exchange) throws before any endpoint identity is
 * known, so there is nothing to persist — it surfaces as `{ok:false}` for
 * route.ts to map to 400/502.
 */
import type { ChannelPlatform, ConnectedEndpoint, MetaGraphClient } from "@chaty/core";
import { completeMetaConnect, completeWhatsAppConnect, upsertChannelConnection } from "@chaty/core";
import { z } from "zod";

const metaGroupSchema = z.object({
  platformGroup: z.literal("meta"),
  code: z.string().trim().min(1),
});
const whatsappGroupSchema = z.object({
  platformGroup: z.literal("whatsapp"),
  code: z.string().trim().min(1),
  wabaId: z.string().trim().min(1),
  phoneNumberId: z.string().trim().min(1),
});

export const metaConnectBodySchema = z.discriminatedUnion("platformGroup", [
  metaGroupSchema,
  whatsappGroupSchema,
]);
export type MetaConnectInput = z.infer<typeof metaConnectBodySchema>;

export interface MetaConnectDeps {
  /** Injected Graph client — tests pass a mock; the route passes HttpMetaGraphClient. */
  client: MetaGraphClient;
}

/** The client-safe DTO for one persisted endpoint row — NEVER the credentials. */
export interface PersistedMetaConnection {
  id: string;
  platform: ChannelPlatform;
  externalRef: string;
  status: string;
}

export type MetaConnectResult =
  | { ok: true; connections: PersistedMetaConnection[] }
  | {
      ok: false;
      /** the completion function's thrown Error#message — a short, secret-free code */
      error: string;
    };

/**
 * Validate + run Embedded-Signup completion + persist one encrypted
 * channel_connections row per returned ConnectedEndpoint. Pure w.r.t. HTTP
 * (no NextRequest/NextResponse) so it is directly unit-testable with a mock
 * MetaGraphClient.
 */
export async function persistMetaConnect(
  tenantId: string,
  raw: unknown,
  deps: MetaConnectDeps,
): Promise<MetaConnectResult> {
  const input = metaConnectBodySchema.parse(raw);

  let rows: ConnectedEndpoint[];
  try {
    rows =
      input.platformGroup === "meta"
        ? await completeMetaConnect(deps.client, { code: input.code, platformGroup: "meta" })
        : [
            await completeWhatsAppConnect(deps.client, {
              code: input.code,
              wabaId: input.wabaId,
              phoneNumberId: input.phoneNumberId,
            }),
          ];
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "graph_error" };
  }

  const connections: PersistedMetaConnection[] = [];
  for (const row of rows) {
    // C5: upsertChannelConnection returns the bare id string — never `{id}`.
    const id = await upsertChannelConnection(tenantId, row);
    connections.push({ id, platform: row.platform, externalRef: row.externalRef, status: row.status });
  }
  return { ok: true, connections };
}
```

```ts
// apps/web/src/app/api/admin/channels/meta/connect/route.ts
/**
 * POST /api/admin/channels/meta/connect — SP1 per-tenant Meta/WhatsApp CONNECT
 * via Embedded Signup (design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4).
 * The client JS SDK (Login for Business / WhatsApp Embedded Signup) returns a
 * short-lived `code` (+ for WhatsApp, waba_id/phone_number_id); this route
 * exchanges it SERVER-SIDE (app secret never reaches the browser), subscribes
 * the app to each Page/WABA, and persists one encrypted channel_connections
 * row per messaging endpoint.
 *
 * Thin per CLAUDE.md: requireTenant() → entitlement gate → @chaty/core
 * completion (injected HttpMetaGraphClient) → persistMetaConnect → JSON.
 */
import { countChannels, HttpMetaGraphClient } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { requireWithinLimit } from "@/lib/entitlements";
import { persistMetaConnect } from "./_lib";
import { withRouteErrors } from "../../http";

/** A completion error the tenant can fix by retrying signup (bad/expired code) → 400. */
const USER_FIXABLE = new Set(["invalid_code", "code_expired", "invalid_input"]);

/** Built per-request (not module-level) so a missing env fails the request, not the boot. */
function metaGraphClient(): HttpMetaGraphClient {
  return new HttpMetaGraphClient({
    appId: process.env.META_APP_ID ?? "",
    appSecret: process.env.META_APP_SECRET ?? "",
    graphVersion: process.env.META_GRAPH_VERSION ?? "v21.0",
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    // Same 402 plan_limit convention as the sibling POST /api/admin/channels
    // (route.ts:52) — a single-slot gate before the (up to 2-row) Meta
    // completion write, using the SAME (now-fixed) countChannels counter so a
    // disabled/failed row never blocks a reconnect. A reconnect landing
    // exactly at the cap is the same accepted edge the sibling route
    // documents (falls through the count gate; the plan's channel feature
    // gate still holds).
    await requireWithinLimit(tenant.id, "maxChannels", countChannels);
    const result = await persistMetaConnect(tenant.id, raw, { client: metaGraphClient() });
    if (!result.ok) {
      const status = USER_FIXABLE.has(result.error) ? 400 : 502;
      return NextResponse.json(
        {
          error: result.error,
          message:
            status === 400
              ? "Could not connect — the signup code was invalid or expired. Try again."
              : "Meta rejected the connection. Try again shortly.",
        },
        { status },
      );
    }
    // C11: {items: [...]} — matches Task 9's connectMeta() client and the
    // sibling getChannels()/disconnectChannel envelope convention (NOT
    // {connections: [...]}).
    return NextResponse.json({ items: result.connections }, { status: 201 });
  });
}
```

Now the `countChannels` fix — current verified content of `packages/core/src/plans/entitlements.ts`:

```ts
// packages/core/src/plans/entitlements.ts:14-15 (current)
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
```
becomes:
```ts
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { activeConnectionCount } from "../channels/connections";
```

```ts
// packages/core/src/plans/entitlements.ts:191-197 (current — the bug)
/**
 * Connected channels = channel_connections rows (ANY status). The always-on
 * widget is NOT a row here, so it never counts against maxChannels.
 */
export async function countChannels(tenantId: string): Promise<number> {
  return countRows(tenantId, "channel_connections");
}
```
becomes:
```ts
/**
 * Connected channels for `maxChannels` (SP1 fix, 2026-07-27): delegates to
 * activeConnectionCount so this counts only LIVE rows — active |
 * pending_review | needs_reauth. `disabled`/`failed` rows are terminal and
 * must NOT occupy quota forever. Previously this counted EVERY channel_connections row
 * regardless of status (countRows unfiltered) — a live lockout bug: a tenant
 * who disconnected+reconnected enough times could never connect again even
 * with free slots (SP1 design §1/§3). The always-on widget is not a
 * channel_connections row at all, so it never counted either way.
 */
export async function countChannels(tenantId: string): Promise<number> {
  return activeConnectionCount(tenantId);
}
```
`apps/web/src/app/api/admin/channels/route.ts:52` needs **no code change** — it already calls the `countChannels` symbol, which is now correct everywhere it's used (including `apps/web/src/app/api/admin/plan/_lib.ts:115`'s display count).

- [ ] **Step 4: Run it, expect PASS**

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts
```
Expected:
```
Test Files  1 passed (1)
     Tests  8 passed (8)
```

- [ ] **Step 5: Typecheck + commit**

```bash
pnpm --filter @chaty/web typecheck
pnpm --filter @chaty/core typecheck
git add apps/web/src/app/api/admin/channels/meta/connect/_lib.ts \
        apps/web/src/app/api/admin/channels/meta/connect/route.ts \
        apps/web/src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts \
        packages/core/src/plans/entitlements.ts
git commit -m "$(cat <<'EOF'
feat(web): SP1 Meta/WhatsApp Embedded Signup connect route

Add POST /api/admin/channels/meta/connect: exchanges the client SDK's
short-lived code server-side, fans a connected Page out into messenger+
instagram rows sharing the Page token, and persists WhatsApp as a single
phone_number_id row — all encrypted, tenant-scoped, subscribed_apps already
run by the injected MetaGraphClient completion.

Also fixes the maxChannels live lockout bug: countChannels now delegates to
activeConnectionCount (active|pending|needs_reauth) instead of counting every
channel_connections row regardless of status, so disabled/failed rows no
longer occupy quota forever.

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 9: Disconnect unsubscribes from Graph + admin UI (Embedded Signup launch, status chips, Reconnect)

**Files:**
- Modify: `apps/web/src/app/api/admin/channels/_lib.ts` (import block lines 27-35; `ConnectChannelDeps` lines 155-158; `// Disconnect` section lines 259-301)
- Modify: `apps/web/src/app/api/admin/channels/[id]/route.ts` (docblock lines 2-6)
- Modify: `apps/web/src/app/api/admin/channels/channels.test.ts` (imports lines 9-29; append a new `describe` block after line 220)
- Modify: `apps/web/src/components/integrations/channels-api.ts` (insert after line 36, before the existing `disconnectChannel` at line 38)
- Modify: `apps/web/src/components/integrations/channels-panel.tsx` (full replacement of lines 1-220; `ConnectForm`, lines 222-268, is unchanged)
- Create: `apps/web/src/components/integrations/channels-api.test.ts`

**Interfaces:**
Consumes — `MetaGraphClient` (interface) + `HttpMetaGraphClient` (class) from `packages/core/src/channels/meta-graph.ts` (Task 3, C1; re-exported via `packages/core/src/channels/index.ts` → `@chaty/core`), specifically `unsubscribePageApp(pageId: string, pageToken: string): Promise<void>` and `unsubscribeWabaApp(wabaId: string, token: string): Promise<void>`; `decryptCredential<T>(blob: string): T` from `packages/core/src/crypto/credential.ts:165` (re-exported via `@chaty/core`); `channelConnections.metadata` / `channelConnections.expiresAt` columns (migration 0020, Task 1); `upsertChannelConnection(tenantId: string, endpoint: ConnectedEndpoint): Promise<string>` (C4/C5) from `packages/core/src/channels/connections.ts` (Task 2 — used only to seed new-shape rows in this task's tests); `createLogger`, `errorFields`, `LOG_SOURCE` from `apps/web/src/lib/log.ts` (existing — `LOG_SOURCE.channelMeta = "chaty.channel.meta"` already anticipates this).
Produces — `disconnectChannel(tenantId: string, connectionId: string, deps?: ConnectChannelDeps): Promise<boolean>` (`apps/web/src/app/api/admin/channels/_lib.ts`), now unsubscribe-then-disable for Meta-family rows, reading credentials via the C3 platform-exact field names (C10 — never a generic `token`), and NEVER leaving a row stranded even when the Graph call throws (C10 — the failure is logged secret-free, not swallowed silently); `ConnectChannelDeps.graph?: MetaGraphClient` (new injectable test seam, alongside the existing `.telegram`); `connectMeta(input: ConnectMetaInput): Promise<{ items: ChannelConnection[] }>` + `type ConnectMetaInput = { platformGroup: "meta" | "whatsapp"; code: string; wabaId?: string; phoneNumberId?: string }` (`apps/web/src/components/integrations/channels-api.ts`, already `{items}` per C11) — the Embedded-Signup completion call the panel's Task-8 route (`POST /api/admin/channels/meta/connect`) consumes.

- [ ] **Step 1: Write the failing tests**

`apps/web/src/components/integrations/channels-api.test.ts` (new file):

```ts
/**
 * Client contract test for channels-api.ts's connectMeta (SP1 Embedded Signup
 * completion call). No live network — mocks global fetch and asserts the
 * request shape (URL, method, body) the server route
 * (/api/admin/channels/meta/connect) expects. The FB.login popup itself is
 * validated manually in dev mode — not unit-testable in a node test env with
 * no window/FB SDK (SP1 design §9).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectMeta } from "./channels-api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connectMeta", () => {
  it("POSTs {platformGroup, code} to /api/admin/channels/meta/connect for the Messenger/IG flow", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await connectMeta({ platformGroup: "meta", code: "AQD_shortlived_code" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/admin/channels/meta/connect");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      platformGroup: "meta",
      code: "AQD_shortlived_code",
    });
  });

  it("carries wabaId + phoneNumberId for the WhatsApp Embedded Signup flow", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await connectMeta({
      platformGroup: "whatsapp",
      code: "AQD_wa_code",
      wabaId: "999888777",
      phoneNumberId: "10987654321",
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      platformGroup: "whatsapp",
      code: "AQD_wa_code",
      wabaId: "999888777",
      phoneNumberId: "10987654321",
    });
  });

  it("surfaces a non-2xx response as an ApiError, same contract as the other channel calls", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: "invalid_input", message: "Validation failed." }, 400));
    vi.stubGlobal("fetch", fetchMock);

    await expect(connectMeta({ platformGroup: "meta", code: "bad" })).rejects.toMatchObject({
      status: 400,
      code: "invalid_input",
    });
  });
});
```

Append to `apps/web/src/app/api/admin/channels/channels.test.ts` (add `encryptCredential, upsertChannelConnection, type MetaGraphClient` to the existing `@chaty/core` import at lines 18-23 — `channelConnections`/`withTenant` are already imported from `@chaty/db` there — then append after line 220):

```ts
const noopGraph: MetaGraphClient = {
  exchangeCode: async () => ({ accessToken: "noop" }),
  getLongLivedToken: async () => ({ accessToken: "noop" }),
  listManagedPages: async () => [],
  getPageInstagram: async () => null,
  subscribePageApp: async () => {},
  unsubscribePageApp: async () => {},
  waRegisterPhone: async () => {},
  subscribeWabaApp: async () => {},
  unsubscribeWabaApp: async () => {},
};

describe("disconnect — Meta-family unsubscribes from Graph first (SP1, C10)", () => {
  it("unsubscribes messenger via its own external_ref as the page id", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "700100",
      credentials: { pageId: "700100", pageAccessToken: "PAGE_TOKEN_ABC" },
      expiresAt: null,
      metadata: { pageName: "Test Page" },
      status: "active",
    });
    const calls: Array<{ pageId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pageId, token) => {
        calls.push({ pageId, token });
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(calls).toEqual([{ pageId: "700100", token: "PAGE_TOKEN_ABC" }]);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === id)?.status).toBe("disabled");
  });

  it("unsubscribes instagram via metadata.pageId, not its own ig external_ref, reading credentials.pageAccessToken (C3, not a generic token field)", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "17841400000000999",
      credentials: { pageId: "700200", pageAccessToken: "PAGE_TOKEN_XYZ", igId: "17841400000000999" },
      expiresAt: null,
      metadata: { pageId: "700200" },
      status: "active",
    });
    const calls: Array<{ pageId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pageId, token) => {
        calls.push({ pageId, token });
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(calls).toEqual([{ pageId: "700200", token: "PAGE_TOKEN_XYZ" }]);
  });

  it("unsubscribes whatsapp via metadata.wabaId, reading credentials.accessToken (C3)", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "10987654399",
      credentials: { accessToken: "WA_TOKEN_1", phoneNumberId: "10987654399" },
      expiresAt: null,
      metadata: { wabaId: "999888777" },
      status: "active",
    });
    const calls: Array<{ wabaId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribeWabaApp: async (wabaId, token) => {
        calls.push({ wabaId, token });
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(calls).toEqual([{ wabaId: "999888777", token: "WA_TOKEN_1" }]);
  });

  it("a Graph unsubscribe failure does not block disable (best-effort, C10) — still sets status='disabled'", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "700300",
      credentials: { pageId: "700300", pageAccessToken: "PAGE_TOKEN_FAIL" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        throw new Error("Graph 500");
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === id)?.status).toBe("disabled");
  });

  it("a row whose credentials never carried a Meta access token disables without touching the Graph client", async () => {
    // Simulates a malformed/never-fully-connected row (not the legacy
    // manual-paste path, which per C3 already writes the SAME pageId/
    // pageAccessToken shape and so IS correctly unsubscribed by the fix
    // below — see connectChannel/decryptToken in _lib.ts). Seeded directly
    // (bypassing upsertChannelConnection's credential validation) since no
    // real write path in this codebase produces this shape.
    const id = await withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .insert(channelConnections)
        .values({
          tenantId,
          platform: "messenger",
          credentials: encryptCredential({ pageId: "9001" }), // no pageAccessToken
          externalRef: "9001",
          status: "active",
        })
        .returning({ id: channelConnections.id });
      return row!.id;
    });
    let called = false;
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        called = true;
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(called).toBe(false);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === id)?.status).toBe("disabled");
  });

  it("a legacy manual-paste dormant row shares the SAME C3 credential shape, so disconnect unsubscribes it too", async () => {
    const res = await connectChannel(tenantId, {
      platform: "messenger",
      pageId: "9002",
      pageAccessToken: "EAAmessengerTokenDormant",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const calls: Array<{ pageId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pageId, token) => {
        calls.push({ pageId, token });
      },
    };

    expect(await disconnectChannel(tenantId, res.connection.id, { graph })).toBe(true);
    expect(calls).toEqual([{ pageId: "9002", token: "EAAmessengerTokenDormant" }]);
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/app/api/admin/channels/channels.test.ts
```
Expected: the three "unsubscribes …" assertions and the "legacy manual-paste dormant row" assertion FAIL — `expect(calls).toEqual([{...}])` sees `calls` still `[]` (current `disconnectChannel` never touches a Graph client, only flips `status`, and `decryptToken` reads a nonexistent `token` field). The "a row whose credentials never carried a Meta access token" test passes trivially either way (no regression signal by itself — kept for coverage of the genuinely-no-token branch).

```
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/components/integrations/channels-api.test.ts
```
Expected: `TypeError: connectMeta is not a function` — `channels-api.ts` doesn't export it yet.

- [ ] **Step 3: Implement**

`apps/web/src/app/api/admin/channels/_lib.ts` — replace the import block (lines 27-35):

```ts
import { channelConnections, withTenant } from "@chaty/db";
import {
  connectTelegramChannel,
  decryptCredential,
  disconnectTelegramChannel,
  drizzleOperators,
  encryptCredential,
  HttpMetaGraphClient,
  type ConnectTelegramDeps,
  type MetaGraphClient,
} from "@chaty/core";
import { z } from "zod";
// RELATIVE import, not the `@/lib/log` alias — this file's own docstring
// already avoids `@/` aliases (the vitest runner testing channels.test.ts
// doesn't resolve them); every sibling _lib.ts (webhooks/telegram, /whatsapp,
// /meta, /stripe) imports the logger the same relative way.
import { createLogger, errorFields, LOG_SOURCE } from "../../../../lib/log";

const log = createLogger(LOG_SOURCE.channelMeta);
```

Replace `ConnectChannelDeps` (lines 155-158):

```ts
export interface ConnectChannelDeps {
  /** Injected into @chaty/core connectTelegramChannel (tests pass a mock Bot API client). */
  telegram?: ConnectTelegramDeps;
  /** Injected Graph client for Meta-family disconnect unsubscribe (tests pass a mock — no live calls). Defaults to HttpMetaGraphClient. */
  graph?: MetaGraphClient;
}
```

Replace the entire `// Disconnect` section (lines 259-301):

```ts
// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

/** Meta-family platforms whose disconnect must unsubscribe from Graph first (SPEC §10). */
function isMetaFamily(platform: string): platform is "whatsapp" | "messenger" | "instagram" {
  return platform === "whatsapp" || platform === "messenger" || platform === "instagram";
}

/**
 * The credentials object's access-token key, per Meta-family platform (C3 —
 * the SAME shapes upsertChannelConnection validates and writes; identical map
 * to Task 6's token-refresh.ts TOKEN_FIELD, kept local here since this module
 * doesn't otherwise depend on token-refresh.ts). There is NO generic `token`
 * field on any real row — messenger/instagram decrypt to `pageAccessToken`,
 * whatsapp to `accessToken`.
 */
const DISCONNECT_TOKEN_FIELD: Record<"whatsapp" | "messenger" | "instagram", string> = {
  whatsapp: "accessToken",
  messenger: "pageAccessToken",
  instagram: "pageAccessToken",
};

/** Decrypt the row's platform-exact access token (C3), or null on any failure — never throws (mirrors resolve.ts's decryptCreds). */
function decryptToken(platform: "whatsapp" | "messenger" | "instagram", raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    const field = DISCONNECT_TOKEN_FIELD[platform];
    return typeof obj[field] === "string" ? (obj[field] as string) : null;
  } catch {
    return null;
  }
}

/** Read a string field off the (plaintext, non-secret) metadata jsonb column. */
function metaString(metadata: unknown, key: string): string | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const v = (metadata as Record<string, unknown>)[key];
  return typeof v === "string" ? v : null;
}

/**
 * Best-effort Graph unsubscribe before a Meta-family row is disabled (SPEC §10,
 * C10: disconnect UNSUBSCRIBES, then ALWAYS flips status=disabled — a Graph
 * failure must never strand a row as undeletable). Mirrors Telegram's
 * best-effort deleteWebhook: a failure here (already-revoked token, network
 * blip, client construction failing on a missing env var, or a row whose
 * credentials never carried the platform's token field at all) does NOT
 * throw out of this function — it's logged secret-free (platform + externalRef
 * only, NEVER the token) and swallowed, so the caller (disconnectChannel)
 * unconditionally proceeds to disable the row regardless of what happened here.
 */
async function unsubscribeMetaFamily(
  platform: "whatsapp" | "messenger" | "instagram",
  externalRef: string | null,
  credentials: unknown,
  metadata: unknown,
  graph: MetaGraphClient | undefined,
): Promise<void> {
  const token = decryptToken(platform, credentials);
  if (!token) return; // never-subscribed / malformed credentials — nothing to unsubscribe

  try {
    const client = graph ?? new HttpMetaGraphClient();
    if (platform === "whatsapp") {
      const wabaId = metaString(metadata, "wabaId") ?? externalRef;
      if (wabaId) await client.unsubscribeWabaApp(wabaId, token);
      return;
    }
    // messenger: external_ref IS the page id. instagram: the owning page id
    // lives in metadata.pageId (the counterpart to messenger's linked-ig-id) —
    // subscribed_apps rides on the Page for both (design §4/§10).
    const pageId = platform === "messenger" ? externalRef : metaString(metadata, "pageId");
    if (pageId) await client.unsubscribePageApp(pageId, token);
  } catch (err) {
    // C10: best-effort — never throws out of here; the row is disabled
    // regardless (see disconnectChannel). Still visible to ops, secret-free.
    log.warn("meta_unsubscribe_failed", { platform, externalRef, ...errorFields(err) });
  }
}

/** Returns false when the id is missing/foreign for this tenant (→ uniform 404). */
export async function disconnectChannel(
  tenantId: string,
  connectionId: string,
  deps: ConnectChannelDeps = {},
): Promise<boolean> {
  if (!z.uuid().safeParse(connectionId).success) return false;

  const row = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        platform: channelConnections.platform,
        externalRef: channelConnections.externalRef,
        credentials: channelConnections.credentials,
        metadata: channelConnections.metadata,
      })
      .from(channelConnections)
      .where(
        and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)),
      )
      .limit(1);
    return rows[0] ?? null;
  });
  if (row === null) return false;

  const platform = row.platform;
  if (platform === "telegram") {
    // @chaty/core detaches the webhook (best-effort) and marks the row disabled,
    // keeping it so conversation history stays attributable.
    const res = await disconnectTelegramChannel(tenantId, connectionId, deps.telegram ?? {});
    return res.ok;
  }

  if (isMetaFamily(platform)) {
    await unsubscribeMetaFamily(platform, row.externalRef, row.credentials, row.metadata, deps.graph);
  }

  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(channelConnections)
      .set({ status: "disabled" })
      .where(
        and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)),
      );
  });
  return true;
}
```

`apps/web/src/app/api/admin/channels/[id]/route.ts` — replace the docblock prose (lines 2-6):

```ts
 * DELETE /api/admin/channels/:id — disconnect a customer channel (SPEC §11.1,
 * SP1 §10). Telegram detaches its webhook (best-effort) and the row is marked
 * `disabled` (kept so conversation history stays attributable); Meta-family
 * rows (whatsapp/messenger/instagram) first unsubscribe from Graph
 * `subscribed_apps` (best-effort — see _lib.ts's disconnectChannel), then are
 * marked disabled. A missing/foreign id is a uniform 404 (RLS-invisible → not
 * yours == does not exist).
```

`apps/web/src/components/integrations/channels-api.ts` — insert after line 36 (before the existing `disconnectChannel`):

```ts
export type MetaPlatformGroup = "meta" | "whatsapp";

/**
 * SP1 Embedded Signup completion: the short-lived `code` (+ WhatsApp
 * waba_id/phone_number_id) the Meta JS SDK returns client-side. Exchanged
 * server-side for long-lived tokens — the app secret never reaches the browser.
 */
export interface ConnectMetaInput {
  platformGroup: MetaPlatformGroup;
  code: string;
  wabaId?: string;
  phoneNumberId?: string;
}

export function connectMeta(input: ConnectMetaInput): Promise<{ items: ChannelConnection[] }> {
  return apiFetch<{ items: ChannelConnection[] }>("/api/admin/channels/meta/connect", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
```

`apps/web/src/components/integrations/channels-panel.tsx` — replace lines 1-220 (the file's `ConnectForm`, lines 222-268, is unchanged and is now used for Telegram only):

```tsx
"use client";

/**
 * Customer channels (SPEC §11.1 / §15.2, SP1 connect design). Telegram: paste a
 * BotFather token (LIVE). WhatsApp / Messenger / Instagram: Meta Embedded
 * Signup — the JS SDK returns a short-lived code (+ WA waba_id/phone_number_id)
 * which we POST to /api/admin/channels/meta/connect; the server exchanges it
 * for long-lived tokens and subscribes the app to webhooks. The FB.login popup
 * itself is only exercisable in a real browser against the founder's Meta app
 * (dev mode) — validated manually, not by this file's automated tests.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api";
import {
  IntegrationRow,
  IntegrationSection,
  RowGroupLabel,
  StatusChip,
  type StatusTone,
} from "./integration-row";
import {
  connectChannel,
  connectMeta,
  disconnectChannel,
  getChannels,
  type ChannelConnection,
  type ChannelPlatform,
  type ConnectChannelInput,
  type ConnectMetaInput,
  type MetaPlatformGroup,
} from "./channels-api";

const QK = ["channels"] as const;

function errMessage(e: unknown): string {
  return e instanceof ApiError ? e.message : "Something went wrong.";
}

/** Per-connection status → chip tone. C9: the vocabulary is active | pending_review | needs_reauth | disabled | failed — never a bare "pending". */
function connStatus(c: ChannelConnection): { tone: StatusTone; label: string } {
  switch (c.status) {
    case "active":
      return { tone: "live", label: "Live" };
    case "pending_review":
      return { tone: "wait", label: "Pending review" };
    case "needs_reauth":
      return { tone: "bad", label: "Needs reconnect" };
    case "failed":
      return { tone: "bad", label: "Failed" };
    default:
      return { tone: "off", label: "Disabled" };
  }
}

/** Row-level status rolled up from a platform's connections. */
function rowStatus(connections: ChannelConnection[]): { tone: StatusTone; label: string } {
  if (connections.some((c) => c.status === "active")) return { tone: "live", label: "Live" };
  if (connections.some((c) => c.status === "needs_reauth"))
    return { tone: "bad", label: "Needs reconnect" };
  if (connections.some((c) => c.status === "failed")) return { tone: "bad", label: "Failed" };
  if (connections.some((c) => c.status === "pending_review")) return { tone: "wait", label: "Pending" };
  return { tone: "off", label: "Not connected" };
}

interface FieldSpec {
  name: string;
  label: string;
  placeholder?: string;
  type?: string;
}

interface PlatformMeta {
  monogram: string;
  title: string;
  meta: string;
  hint: string;
  refLabel: string;
  /** Telegram only — the manual paste form. */
  fields?: FieldSpec[];
  /** Meta-family only — the Embedded-Signup launch button label + group. */
  cta?: string;
  signupGroup?: MetaPlatformGroup;
}

const PLATFORM_META: Record<ChannelPlatform, PlatformMeta> = {
  telegram: {
    monogram: "TG",
    title: "Telegram",
    meta: "Paste a BotFather token — live in ~5 min",
    hint: "Create a bot with @BotFather, then paste its token. We verify, encrypt, and point the webhook at your workspace.",
    refLabel: "bot",
    fields: [{ name: "botToken", label: "Bot token", placeholder: "123456:ABC-DEF…" }],
  },
  whatsapp: {
    monogram: "WA",
    title: "WhatsApp Business",
    meta: "Cloud API — connect via Meta Embedded Signup",
    hint: "Connect your WhatsApp Business number through Meta's signup flow. We never see your password — only a short-lived code we exchange server-side.",
    refLabel: "number",
    cta: "Connect WhatsApp",
    signupGroup: "whatsapp",
  },
  messenger: {
    monogram: "MS",
    title: "Facebook Messenger",
    meta: "Same Facebook Login as Instagram",
    hint: "Connect a Facebook Page through Meta's Embedded Signup. We subscribe your Page to messaging webhooks automatically.",
    refLabel: "page",
    cta: "Connect via Facebook",
    signupGroup: "meta",
  },
  instagram: {
    monogram: "IG",
    title: "Instagram DM",
    meta: "Same Facebook Login as Messenger",
    hint: "Connecting a Page above also links its Instagram professional account here, if one is attached.",
    refLabel: "account",
    cta: "Connect via Facebook",
    signupGroup: "meta",
  },
};

const META_FAMILY: ChannelPlatform[] = ["whatsapp", "messenger", "instagram"];

// ---------------------------------------------------------------------------
// Meta JS SDK loader + Embedded Signup launch (SP1 design §4/§8).
// ---------------------------------------------------------------------------

interface FacebookLoginResponse {
  status: string;
  authResponse?: { code?: string } | null;
}

interface FacebookSdk {
  init: (opts: { appId: string; version: string; xfbml?: boolean }) => void;
  login: (
    callback: (response: FacebookLoginResponse) => void,
    options: Record<string, unknown>,
  ) => void;
}

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

let metaSdkPromise: Promise<void> | null = null;

/** Loads + inits the Meta JS SDK exactly once per page. appId/version are the
 * PUBLIC founder config (NEXT_PUBLIC_META_*, set alongside the server-only
 * META_APP_SECRET) — the app secret never reaches the browser (SP1 §7). */
function loadMetaSdk(): Promise<void> {
  if (typeof window === "undefined") return Promise.reject(new Error("no window"));
  if (window.FB) return Promise.resolve();
  if (metaSdkPromise) return metaSdkPromise;
  metaSdkPromise = new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB?.init({
        appId: process.env.NEXT_PUBLIC_META_APP_ID ?? "",
        version: process.env.NEXT_PUBLIC_META_GRAPH_VERSION ?? "v21.0",
        xfbml: false,
      });
      resolve();
    };
    if (document.getElementById("facebook-jssdk")) return;
    const script = document.createElement("script");
    script.id = "facebook-jssdk";
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.onerror = () => reject(new Error("Failed to load the Meta SDK."));
    document.body.appendChild(script);
  });
  return metaSdkPromise;
}

/** WA Embedded Signup posts session info via window `message` (SDK-documented),
 * separate from FB.login's `code` callback — captured into a ref so the login
 * callback can pair the two when it fires. */
function useWhatsAppSignupSession() {
  const sessionRef = useRef<{ wabaId: string; phoneNumberId: string } | null>(null);
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== "https://www.facebook.com") return;
      try {
        const data = JSON.parse(event.data as string) as {
          type?: string;
          event?: string;
          data?: { waba_id?: string; phone_number_id?: string };
        };
        if (data.type === "WA_EMBEDDED_SIGNUP" && data.event === "FINISH" && data.data) {
          const { waba_id, phone_number_id } = data.data;
          if (waba_id && phone_number_id) {
            sessionRef.current = { wabaId: waba_id, phoneNumberId: phone_number_id };
          }
        }
      } catch {
        // not our message — ignore
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return sessionRef;
}

export function ChannelsPanel() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: QK, queryFn: getChannels });
  const invalidate = () => qc.invalidateQueries({ queryKey: QK });

  const connect = useMutation({
    mutationFn: (input: ConnectChannelInput) => connectChannel(input),
    onSuccess: () => {
      toast.success("Channel connected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const disconnect = useMutation({
    mutationFn: disconnectChannel,
    onSuccess: () => {
      toast.success("Channel disconnected.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });
  const connectMetaMut = useMutation({
    mutationFn: (input: ConnectMetaInput) => connectMeta(input),
    onSuccess: () => {
      toast.success("Meta connection complete.");
      void invalidate();
    },
    onError: (e) => toast.error(errMessage(e)),
  });

  const waSession = useWhatsAppSignupSession();

  const launchMetaSignup = useCallback(async () => {
    try {
      await loadMetaSdk();
    } catch {
      toast.error("Could not load the Meta SDK.");
      return;
    }
    window.FB?.login(
      (response) => {
        const code = response.authResponse?.code;
        if (!code) return; // popup closed / cancelled — no toast
        connectMetaMut.mutate({ platformGroup: "meta", code });
      },
      {
        config_id: process.env.NEXT_PUBLIC_META_LOGIN_CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,
      },
    );
  }, [connectMetaMut]);

  const launchWhatsAppSignup = useCallback(async () => {
    try {
      await loadMetaSdk();
    } catch {
      toast.error("Could not load the Meta SDK.");
      return;
    }
    window.FB?.login(
      (response) => {
        const code = response.authResponse?.code;
        const session = waSession.current;
        if (!code || !session) {
          toast.error("WhatsApp signup did not complete — try again.");
          return;
        }
        connectMetaMut.mutate({
          platformGroup: "whatsapp",
          code,
          wabaId: session.wabaId,
          phoneNumberId: session.phoneNumberId,
        });
      },
      {
        config_id: process.env.NEXT_PUBLIC_META_WHATSAPP_CONFIG_ID,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, featureType: "", sessionInfoVersion: "3" },
      },
    );
  }, [waSession, connectMetaMut]);

  const launchSignup = (group: MetaPlatformGroup | undefined) =>
    group === "whatsapp" ? launchWhatsAppSignup() : launchMetaSignup();

  const byPlatform = (p: ChannelPlatform): ChannelConnection[] =>
    (data?.items ?? []).filter((c) => c.platform === p && c.status !== "disabled");

  const renderRow = (platform: ChannelPlatform) => {
    const meta = PLATFORM_META[platform];
    const connections = byPlatform(platform);
    return (
      <IntegrationRow
        key={platform}
        monogram={meta.monogram}
        name={meta.title}
        meta={meta.meta}
        status={rowStatus(connections)}
      >
        <p className="text-muted-foreground text-sm">{meta.hint}</p>

        {connections.length > 0 && (
          <ul className="flex flex-col gap-2">
            {connections.map((c) => {
              const st = connStatus(c);
              return (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground font-mono text-xs break-all">
                    {meta.refLabel}: {c.externalRef ?? "—"}
                  </span>
                  <div className="flex items-center gap-2">
                    <StatusChip tone={st.tone} label={st.label} />
                    {c.status === "needs_reauth" && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void launchSignup(meta.signupGroup)}
                        disabled={connectMetaMut.isPending}
                      >
                        Reconnect
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => disconnect.mutate(c.id)}
                      disabled={disconnect.isPending}
                    >
                      Disconnect
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {platform === "telegram" ? (
          <ConnectForm
            platform={platform}
            fields={meta.fields ?? []}
            pending={connect.isPending}
            submitLabel="Connect"
            onSubmit={(values) => connect.mutate({ platform, ...values } as ConnectChannelInput)}
          />
        ) : (
          <Button
            size="sm"
            className="w-fit"
            onClick={() => void launchSignup(meta.signupGroup)}
            disabled={connectMetaMut.isPending}
          >
            {connectMetaMut.isPending ? "Connecting…" : meta.cta}
          </Button>
        )}
      </IntegrationRow>
    );
  };

  return (
    <IntegrationSection
      title="Channels"
      intro="Your agent answers on every channel with the same grounded brain as the website widget. Credentials are encrypted at rest and never shown again."
    >
      {renderRow("telegram")}
      <RowGroupLabel>Meta channels — one Facebook app powers WhatsApp, Messenger &amp; Instagram</RowGroupLabel>
      {META_FAMILY.map(renderRow)}
      {isLoading && <p className="text-muted-foreground px-1 py-3 text-sm">Loading channels…</p>}
    </IntegrationSection>
  );
}
```

- [ ] **Step 4: Run it, expect PASS**

```
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/app/api/admin/channels/channels.test.ts
```
```
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/components/integrations/channels-api.test.ts
```
Both exit 0, all `it`s green.

- [ ] **Step 5: Typecheck + commit**

```
pnpm --filter @chaty/web typecheck
```
```
git add apps/web/src/app/api/admin/channels/_lib.ts apps/web/src/app/api/admin/channels/[id]/route.ts apps/web/src/app/api/admin/channels/channels.test.ts apps/web/src/components/integrations/channels-api.ts apps/web/src/components/integrations/channels-panel.tsx apps/web/src/components/integrations/channels-api.test.ts
git commit -m "feat(channels): unsubscribe Meta-family rows on disconnect, add Embedded Signup UI (SP1 task 9)"
```

Note: `NEXT_PUBLIC_META_APP_ID` / `NEXT_PUBLIC_META_LOGIN_CONFIG_ID` / `NEXT_PUBLIC_META_WHATSAPP_CONFIG_ID` / `NEXT_PUBLIC_META_GRAPH_VERSION` are founder-provided public config (design §8) referenced by `channels-panel.tsx`; `.env`/`.env.example` are out of this task's assigned files — flag for whoever owns env provisioning if not already added by an earlier task. The FB.login popup flow is exercised manually in dev mode against the founder's Meta app, not by CI.

