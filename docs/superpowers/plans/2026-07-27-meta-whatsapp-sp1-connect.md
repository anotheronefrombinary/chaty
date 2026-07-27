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
- **Status vocabulary** (`text`, no DB enum): `pending | active | needs_reauth | disabled | failed`. `maxChannels` counts `active`+`pending`+`needs_reauth`; **excludes `disabled`+`failed`** (fixing the current lockout bug where `countChannels` counts everything).
- **One row per messaging endpoint:** a connected Page → up to two rows: `messenger` (`external_ref` = page_id) and `instagram` (`external_ref` = linked IG business account id), **both sharing the page access token**; WhatsApp → one `whatsapp` row (`external_ref` = phone_number_id).
- **All Meta Graph HTTP is behind the injectable `MetaGraphClient`.** Unit tests use `MockMetaGraphClient` — **no test hits the network**. The `HttpMetaGraphClient` uses the standard Graph endpoints (spec §10); where a response field name is genuinely uncertain, use the documented standard name + a `// verify vs Graph <version> at build` comment. **This is the ONLY spot allowed a build-time verification** — everything else is exact.
- **No dependency changes:** do NOT run `pnpm add/install/dlx` or edit any `package.json`. All libs present.
- **Migrations** are hand-written SQL in `packages/db/drizzle/NNNN_*.sql` with `--> statement-breakpoint` + a `meta/_journal.json` entry; new columns also declared in `packages/db/src/schema.ts`.
- **Run all package tests against `chaty_test`** (never prod), with the exact env prefix in each task. `pnpm --filter <pkg> typecheck` green before each commit. TDD + one commit per task.
- **Founder / Meta-app inputs (env; from the app the founder creates — Dev mode suffices to build/test):** `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID`, `META_WHATSAPP_CONFIG_ID`, `META_GRAPH_VERSION`. The client-side SDK popup is validated manually in Dev mode against the founder's own test Page/IG/number; **everything else in this plan is unit-testable with the mock.**

## Task dependency order

`Task 1 (migration)` → `Task 2 (connections helpers)` → `Task 3 (MetaGraphClient + mock)` → `Task 4 (meta-connect)` + `Task 5 (whatsapp signup)` → `Task 6 (token-refresh)` → `Task 7 (worker job)` → `Task 8 (connect route + maxChannels fix)` → `Task 9 (disconnect unsubscribe + admin UI)`. Recommended: **1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9**.

## Scope note

This is **SP1 of the 5-sub-project Meta/WhatsApp program**. Out of scope here (own specs/plans): SP2 Data-Deletion/deauthorize callbacks (required to flip the app *Live*), SP3 human handoff (Telegram bridge), SP4 send robustness/media/dropped message types, SP5 WhatsApp 24h-window/templates/opt-out/proactive. The inbound webhook→dispatch path already works once a connection exists — SP1 does not touch it.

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
  -- pending | active | needs_reauth | disabled | failed; existing rows keep
  -- their current 'active' value untouched — no backfill needed.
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
      /** pending | active | needs_reauth | disabled | failed */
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

Produces (later tasks — meta-connect.ts/whatsapp/signup.ts Task 3/4, token-refresh.ts Task 5, the web route Task 7 — import these VERBATIM from `@chaty/core`) —
- `type MetaWhatsAppPlatform = Extract<ChannelPlatform, "whatsapp"|"messenger"|"instagram">`
- `type ChannelConnectionStatus = "pending"|"active"|"needs_reauth"|"disabled"|"failed"`
- `ACTIVE_CHANNEL_STATUSES: readonly ChannelConnectionStatus[]` (= `["active","pending","needs_reauth"]`)
- `interface UpsertChannelConnectionInput { platform: MetaWhatsAppPlatform; externalRef: string; token: string; expiresAt?: Date|null; metadata: Record<string,unknown>; status: ChannelConnectionStatus }`
- `upsertChannelConnection(tenantId: string, input: UpsertChannelConnectionInput): Promise<string>`
- `disconnectChannel(tenantId: string, id: string): Promise<boolean>`
- `activeConnectionCount(tenantId: string): Promise<number>`
- `markNeedsReauth(tenantId: string, id: string): Promise<boolean>`

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/src/channels/connections.test.ts
/**
 * upsertChannelConnection / disconnectChannel / activeConnectionCount /
 * markNeedsReauth — DB-backed (SP1, SPEC §11.1/§14.6). Same posture as the
 * sibling telegram/connect.test.ts: a throwaway tenant per test (tenants FK
 * cascade cleanup), real Postgres (chaty_test), nothing mocked — these helpers
 * have no live-HTTP surface of their own (that's meta-connect.ts / whatsapp/
 * signup.ts, tested separately against a mock MetaGraphClient).
 */
import { randomUUID } from "node:crypto";
import { channelConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { afterAll, describe, expect, it } from "vitest";
import { decryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import type { MetaChannelCredentials } from "./messenger/meta";
import type { WhatsAppCredentials } from "./whatsapp/adapter";
import {
  ACTIVE_CHANNEL_STATUSES,
  activeConnectionCount,
  disconnectChannel,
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
      token: "wa-system-user-token",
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
      token: "page-access-token",
      metadata: { pageName: "Acme Shop" },
      status: "pending",
    });
    const row = await readConnection(tenantId, id);
    expect(row!.expiresAt).toBeNull(); // omitted expiresAt on insert -> column default null
    const creds = decryptCredential<MetaChannelCredentials>(row!.credentials);
    expect(creds.pageId).toBe("page-42");
    expect(creds.pageAccessToken).toBe("page-access-token");
    expect(creds.igId).toBeUndefined();
  });

  it("stores an instagram row carrying the linked pageId from metadata, keyed by igId", async () => {
    const tenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "ig-99",
      token: "page-access-token",
      metadata: { pageId: "page-42", pageName: "Acme Shop" },
      status: "active",
    });
    const row = await readConnection(tenantId, id);
    const creds = decryptCredential<MetaChannelCredentials>(row!.credentials);
    expect(creds.pageId).toBe("page-42");
    expect(creds.pageAccessToken).toBe("page-access-token");
    expect(creds.igId).toBe("ig-99");
  });

  it("throws and writes nothing when an instagram row is missing metadata.pageId", async () => {
    const tenantId = await makeTenant();
    await expect(
      upsertChannelConnection(tenantId, {
        platform: "instagram",
        externalRef: "ig-100",
        token: "page-access-token",
        metadata: {},
        status: "active",
      }),
    ).rejects.toThrow(/metadata\.pageId/);

    const rows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      return tx.select().from(channelConnections).where(eq(channelConnections.tenantId, tenantId));
    });
    expect(rows).toHaveLength(0);
  });

  it("reconnecting the same (tenant, platform, external_ref) rotates fields in place, not a new row", async () => {
    const tenantId = await makeTenant();
    const first = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "5551234",
      token: "old-token",
      metadata: { wabaId: "waba-a" },
      status: "pending",
    });
    const second = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "5551234",
      token: "new-token",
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
  it("counts active + pending + needs_reauth, excludes disabled + failed", async () => {
    const tenantId = await makeTenant();
    expect(ACTIVE_CHANNEL_STATUSES).toEqual(["active", "pending", "needs_reauth"]);

    const statuses = ["active", "pending", "needs_reauth", "disabled", "failed"] as const;
    for (const [i, status] of statuses.entries()) {
      await upsertChannelConnection(tenantId, {
        platform: "whatsapp",
        externalRef: `555000${i}`,
        token: `token-${i}`,
        metadata: {},
        status,
      });
    }

    await expect(activeConnectionCount(tenantId)).resolves.toBe(3);
  });
});

describe("markNeedsReauth", () => {
  it("flips status to needs_reauth; returns false for a foreign id", async () => {
    const tenantId = await makeTenant();
    const otherTenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "7770001",
      token: "token",
      metadata: {},
      status: "active",
    });

    await expect(markNeedsReauth(otherTenantId, id)).resolves.toBe(false);
    const untouched = await readConnection(tenantId, id);
    expect(untouched!.status).toBe("active");

    await expect(markNeedsReauth(tenantId, id)).resolves.toBe(true);
    const flipped = await readConnection(tenantId, id);
    expect(flipped!.status).toBe("needs_reauth");
  });
});

describe("disconnectChannel", () => {
  it("sets status disabled and keeps the row; returns false for a foreign id", async () => {
    const tenantId = await makeTenant();
    const otherTenantId = await makeTenant();
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "7770002",
      token: "token",
      metadata: {},
      status: "active",
    });

    await expect(disconnectChannel(otherTenantId, id)).resolves.toBe(false);
    await expect(disconnectChannel(tenantId, id)).resolves.toBe(true);

    const row = await readConnection(tenantId, id);
    expect(row).not.toBeNull(); // kept, not deleted (history stays attributable)
    expect(row!.status).toBe("disabled");
  });
});

describe("tenant isolation", () => {
  it("activeConnectionCount, markNeedsReauth, and disconnectChannel never see another tenant's rows", async () => {
    const tenantA = await makeTenant();
    const tenantB = await makeTenant();
    const idA = await upsertChannelConnection(tenantA, {
      platform: "whatsapp",
      externalRef: "8880001",
      token: "token-a",
      metadata: {},
      status: "active",
    });
    await upsertChannelConnection(tenantB, {
      platform: "whatsapp",
      externalRef: "8880002",
      token: "token-b",
      metadata: {},
      status: "active",
    });

    await expect(activeConnectionCount(tenantA)).resolves.toBe(1);
    await expect(activeConnectionCount(tenantB)).resolves.toBe(1);

    await expect(markNeedsReauth(tenantB, idA)).resolves.toBe(false);
    await expect(disconnectChannel(tenantB, idA)).resolves.toBe(false);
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
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §6).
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
 * §14.6 SECURITY: `token` is NEVER stored as-is. upsertChannelConnection shapes
 * it into the platform-specific credentials object the EXISTING send adapters
 * already decrypt and validate — metaChannelCredentialsSchema (messenger/meta.ts:
 * {pageId, pageAccessToken, igId?}) for messenger/instagram, whatsappCredentialsSchema
 * (whatsapp/adapter.ts: {accessToken, phoneNumberId}) for whatsapp — then
 * encrypts it with encryptCredential (AES-256-GCM). This keeps
 * MetaChannelAdapter.sendMessage / WhatsAppChannelAdapter unchanged: SP1 does
 * not touch the inbound/send path, only how a row gets created (design §4:
 * "webhooks now arrive → resolveChannelConnection routes to the right
 * tenant/row (unchanged)"). An `instagram` row's metadata MUST carry `pageId`
 * (the linked Facebook Page id) — sendMessage itself only reads
 * pageAccessToken, but metaChannelCredentialsSchema still requires the field,
 * and a later disconnect needs the real Page id to unsubscribe the right asset.
 *
 * Telegram is OUT of scope here — it keeps its own dedicated connect flow
 * (telegram/connect.ts: connectTelegramChannel/disconnectTelegramChannel), so
 * this module's platform type is deliberately narrower than ChannelPlatform.
 *
 * Status vocabulary (text column, no DB enum — design §3/§6): pending | active
 * | needs_reauth | disabled | failed. active+pending+needs_reauth count toward
 * the tenant's maxChannels plan limit (design §3); disabled+failed do not —
 * activeConnectionCount is that count (the fix for the "counts everything
 * forever" lockout bug the call site, packages/core/src/plans/entitlements.ts
 * countChannels, carries today).
 *
 * Upsert follows the SAME manual select-then-write-inside-one-withTenant-
 * transaction posture as connectTelegramChannel (telegram/connect.ts:118-150)
 * — deliberately avoids drizzle's onConflictDoUpdate because the unique index
 * (channel_connections_ref_idx) is PARTIAL (`where external_ref is not null`),
 * which is fiddly as an onConflictDoUpdate target.
 */
import { channelConnections, withTenant } from "@chaty/db";
import { encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { metaChannelCredentialsSchema, type MetaChannelCredentials } from "./messenger/meta";
import type { ChannelPlatform } from "./types";
import { whatsappCredentialsSchema, type WhatsAppCredentials } from "./whatsapp/adapter";

/** SP1's generic upsert only ever writes Meta/WhatsApp endpoints — telegram keeps its own dedicated connect flow. */
export type MetaWhatsAppPlatform = Extract<ChannelPlatform, "whatsapp" | "messenger" | "instagram">;

/** SP1 status vocabulary (design §3/§6) — channel_connections.status stays a plain text column. */
export type ChannelConnectionStatus = "pending" | "active" | "needs_reauth" | "disabled" | "failed";

/** Statuses that count toward the tenant's maxChannels plan limit (design §3). */
export const ACTIVE_CHANNEL_STATUSES: readonly ChannelConnectionStatus[] = [
  "active",
  "pending",
  "needs_reauth",
];

export interface UpsertChannelConnectionInput {
  platform: MetaWhatsAppPlatform;
  /** The messaging endpoint's stable public handle: phone_number_id | page_id | ig business account id. */
  externalRef: string;
  /**
   * The access token to encrypt at rest. Shaped per platform before
   * encryption (see module doc) so the existing send adapters keep decrypting
   * the field names they already expect.
   */
  token: string;
  /**
   * Absolute token expiry, or `null` for a non-expiring token (design §3: FB
   * long-lived user token ~60d, Page/WhatsApp tokens typically non-expiring).
   * Omit entirely to leave an existing row's expiry untouched on reconnect.
   */
  expiresAt?: Date | null;
  /**
   * Non-secret metadata (asset display name, waba_id, linked ig id,
   * subscribed_at, page name — design §5). REQUIRED for an `instagram` row:
   * must include `pageId` (the linked Facebook Page id).
   */
  metadata: Record<string, unknown>;
  status: ChannelConnectionStatus;
}

/**
 * Shape `token` (+ `externalRef`/`metadata`) into the credentials object the
 * EXISTING platform adapters decrypt (see module doc). Throws — never writes a
 * row an adapter cannot later parse — when a platform's required non-secret
 * field is missing from `metadata`.
 */
function buildCredentials(
  platform: MetaWhatsAppPlatform,
  externalRef: string,
  token: string,
  metadata: Record<string, unknown>,
): WhatsAppCredentials | MetaChannelCredentials {
  switch (platform) {
    case "whatsapp":
      return whatsappCredentialsSchema.parse({ accessToken: token, phoneNumberId: externalRef });
    case "messenger":
      return metaChannelCredentialsSchema.parse({ pageId: externalRef, pageAccessToken: token });
    case "instagram": {
      const pageId = metadata.pageId;
      if (typeof pageId !== "string" || pageId.length === 0) {
        throw new Error(
          "upsertChannelConnection: an instagram row requires metadata.pageId (the linked Facebook Page id)",
        );
      }
      return metaChannelCredentialsSchema.parse({ pageId, pageAccessToken: token, igId: externalRef });
    }
    default: {
      const exhaustive: never = platform;
      throw new Error(`upsertChannelConnection: unsupported platform ${String(exhaustive)}`);
    }
  }
}

/**
 * Upsert one channel_connections row by (tenant, platform, external_ref).
 * Reconnecting the same endpoint rotates the encrypted credentials/metadata/
 * status/expiry in place rather than duplicating the row; a new endpoint
 * inserts. Returns the row id.
 */
export async function upsertChannelConnection(
  tenantId: string,
  input: UpsertChannelConnectionInput,
): Promise<string> {
  const credentials = buildCredentials(input.platform, input.externalRef, input.token, input.metadata);
  const cipher = encryptCredential(credentials);

  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const existing = await tx
      .select({ id: channelConnections.id })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, tenantId),
          eq(channelConnections.platform, input.platform),
          eq(channelConnections.externalRef, input.externalRef),
        ),
      )
      .limit(1);

    if (existing[0]) {
      await tx
        .update(channelConnections)
        .set({
          credentials: cipher,
          status: input.status,
          metadata: input.metadata,
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        })
        .where(eq(channelConnections.id, existing[0].id));
      return existing[0].id;
    }

    const [created] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform: input.platform,
        credentials: cipher,
        externalRef: input.externalRef,
        status: input.status,
        metadata: input.metadata,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      })
      .returning({ id: channelConnections.id });
    if (!created) throw new Error("upsertChannelConnection: INSERT returned no row");
    return created.id;
  });
}

/**
 * Disconnect: set status='disabled'. Keeps the row (conversation history stays
 * attributable; a later reconnect re-activates it) — the caller (the SP1 web
 * route) unsubscribes on the Graph side FIRST, then calls this. Returns false
 * when the id is missing/foreign for this tenant (→ uniform 404), never
 * throws on a not-found id.
 */
export async function disconnectChannel(tenantId: string, id: string): Promise<boolean> {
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
 * Count of this tenant's channel_connections rows in an active|pending|
 * needs_reauth status — the maxChannels plan-limit counter (design §3): a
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
 * Flip a connection to `needs_reauth` (Graph error 190 / invalid token, from a
 * send/validate call elsewhere) so the admin panel can surface a Reconnect
 * prompt. Returns false when the id is missing/foreign for this tenant.
 */
export async function markNeedsReauth(tenantId: string, id: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const updated = await tx
      .update(channelConnections)
      .set({ status: "needs_reauth" satisfies ChannelConnectionStatus })
      .where(and(eq(channelConnections.id, id), eq(channelConnections.tenantId, tenantId)))
      .returning({ id: channelConnections.id });
    return updated.length > 0;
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
  disconnectChannel,
  markNeedsReauth,
  upsertChannelConnection,
  type ChannelConnectionStatus,
  type MetaWhatsAppPlatform,
  type UpsertChannelConnectionInput,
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

Notes for the orchestrator (not part of the task body, flagging two things discovered while drafting):
1. This task assumes Task 1 has already landed `expiresAt`/`metadata` on `channelConnections` in `packages/db/src/schema.ts` and migration `0020_channel_connection_lifecycle` — verified the column set does *not* yet exist on the current schema (`packages/db/src/schema.ts:1630-1658`, confirmed against live `chaty_test` via `psql \d channel_connections`), so Task 1 must run before Task 2's tests can pass.
2. `messenger/meta.ts:158` already exports an interface named `MetaGraphClient` (the send-side Graph client, unrelated to the contract's connect-flow `MetaGraphClient` port). Task 3 (`meta-connect.ts`) will need to name its injectable connect-flow client something that doesn't collide on the `@chaty/core` barrel (`export *` from both `./messenger/index` and the new `meta-connect.ts` would otherwise throw a duplicate-export error) — flagging so whoever writes Task 3 picks a distinct name up front.
3. I verified `buildCredentials`'s original design (returning bare `Record<string, unknown>` from a zod-parsed concrete type) fails `tsc --strict` under this repo's `exactOptionalPropertyTypes`/`noUncheckedIndexedAccess` settings — index-signature assignability requires the narrower `WhatsAppCredentials | MetaChannelCredentials` return type used above; confirmed via a standalone `tsc --noEmit` check against the exact `tsconfig.base.json` flags before finalizing.

---

### Task 3: MetaGraphClient port + HTTP impl (Embedded Signup Graph client + mock)
**Files:**
- Create `packages/core/src/channels/meta-graph.ts`
- Create `packages/core/src/channels/meta-graph.test.ts`

**Interfaces:**
Consumes (existing, verified in `packages/core/src/channels/messenger/meta.ts`): `META_GRAPH_BASE` (:45, `"https://graph.facebook.com"`), `metaAppSecret(env?: Record<string,string|undefined>): string | null` (:50-53), `metaGraphVersion(env?: Record<string,string|undefined>): string` (:62-65, validates `vNN.N`, defaults `"v21.0"`, reads env `META_GRAPH_VERSION`) — reused rather than reimplemented.
Produces (from `packages/core/src/channels/meta-graph.ts`, for Task 4 `meta-connect.ts`, Task 5 `whatsapp/signup.ts`, Task 6 `token-refresh.ts`, Task 8 the web connect route): `interface MetaGraphClient` (`exchangeCode`, `getLongLivedToken`, `listManagedPages`, `getPageInstagram`, `subscribePageApp`, `unsubscribePageApp`, `waRegisterPhone`, `subscribeWabaApp`, `unsubscribeWabaApp` — exact contract signatures below), `class HttpMetaGraphClient implements MetaGraphClient`, `class MetaGraphError extends Error { code?; subcode? }`, `class MockMetaGraphClient implements MetaGraphClient`, `type MetaFetchLike`, `type MetaGraphMethod`, `interface MetaGraphCallLog`, `DEFAULT_META_GRAPH_TIMEOUT_MS`. **Naming collision note (load-bearing for later tasks):** `messenger/meta.ts` already exports a *different*, narrower `MetaGraphClient` (send-only: `sendText`), re-exported into the `@chaty/core` barrel via `channels/index.ts → export * from "./messenger/index"`. Do **not** add `export * from "./meta-graph"` to `channels/index.ts` — it would create an ambiguous duplicate `MetaGraphClient` export. Later tasks that need `HttpMetaGraphClient`/`MockMetaGraphClient` outside `packages/core/src/channels/` must add a targeted named re-export (not `export *`) or import the file directly.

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

  it("subscribePageApp POSTs /{pageId}/subscribed_apps with Authorization: Bearer", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).subscribePageApp("PAGE_1", "PAGE_TOKEN_1");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      `https://graph.facebook.com/${VERSION}/PAGE_1/subscribed_apps?subscribed_fields=messages%2Cmessaging_postbacks%2Cmessage_deliveries%2Cmessage_reads`,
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

  it("subscribeWabaApp POSTs /{wabaId}/subscribed_apps with Authorization: Bearer", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).subscribeWabaApp("WABA_1", "WA_TOKEN");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/WABA_1/subscribed_apps`);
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

describe("MockMetaGraphClient", () => {
  it("records calls and returns scriptable results for later-task tests", async () => {
    const mock = new MockMetaGraphClient();
    mock.pages = [{ pageId: "PAGE_1", name: "Acme", pageAccessToken: "PT_1" }];
    mock.igByPage = { PAGE_1: "IG_1" };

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

  it("can be scripted to fail a specific method for partial-subscribe tests", async () => {
    const mock = new MockMetaGraphClient();
    mock.failOn.add("subscribePageApp");
    await expect(mock.subscribePageApp("PAGE_1", "PT_1")).rejects.toBeInstanceOf(MetaGraphError);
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
 * add `export * from "./meta-graph"` to channels/index.ts — it would produce
 * an ambiguous duplicate `MetaGraphClient` export. Any caller outside
 * packages/core/src/channels/ needs a targeted named re-export instead.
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
    // subscribed_fields: verify vs Graph {version} at build — the exact field
    // list Meta requires for Messenger + IG messaging.
    await this.request("POST", `/${encodeURIComponent(pageId)}/subscribed_apps`, {
      query: { subscribed_fields: "messages,messaging_postbacks,message_deliveries,message_reads" },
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
    await this.request("POST", `/${encodeURIComponent(wabaId)}/subscribed_apps`, { token });
  }

  async unsubscribeWabaApp(wabaId: string, token: string): Promise<void> {
    await this.request("DELETE", `/${encodeURIComponent(wabaId)}/subscribed_apps`, { token });
  }
}

// ---------------------------------------------------------------------------
// MockMetaGraphClient — for Tasks 4-6's unit tests (no network, no live creds)
// ---------------------------------------------------------------------------

export type MetaGraphMethod = keyof MetaGraphClient;

export interface MetaGraphCallLog {
  method: MetaGraphMethod;
  args: unknown[];
}

/**
 * A scriptable, recording MetaGraphClient double. Configure `pages` /
 * `igByPage` / the token results before exercising a flow; add a method name
 * to `failOn` to make that call throw MetaGraphError (e.g. to test a
 * partial-subscribe → per-endpoint `failed` status in meta-connect.ts).
 */
export class MockMetaGraphClient implements MetaGraphClient {
  readonly calls: MetaGraphCallLog[] = [];
  readonly failOn = new Set<MetaGraphMethod>();

  exchangeCodeResult: { accessToken: string; expiresInSec?: number } = { accessToken: "mock-user-token" };
  longLivedTokenResult: { accessToken: string; expiresInSec?: number } = {
    accessToken: "mock-long-lived-token",
    expiresInSec: 5_183_944,
  };
  pages: Array<{ pageId: string; name: string; pageAccessToken: string }> = [];
  igByPage: Record<string, string | undefined> = {};

  private record(method: MetaGraphMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    if (this.failOn.has(method)) {
      throw new MetaGraphError(`mock failure: ${method}`);
    }
  }

  async exchangeCode(code: string) {
    this.record("exchangeCode", [code]);
    return this.exchangeCodeResult;
  }

  async getLongLivedToken(shortToken: string) {
    this.record("getLongLivedToken", [shortToken]);
    return this.longLivedTokenResult;
  }

  async listManagedPages(userToken: string) {
    this.record("listManagedPages", [userToken]);
    return this.pages;
  }

  async getPageInstagram(pageId: string, pageToken: string) {
    this.record("getPageInstagram", [pageId, pageToken]);
    const igId = this.igByPage[pageId];
    return igId ? { igId } : null;
  }

  async subscribePageApp(pageId: string, pageToken: string) {
    this.record("subscribePageApp", [pageId, pageToken]);
  }

  async unsubscribePageApp(pageId: string, pageToken: string) {
    this.record("unsubscribePageApp", [pageId, pageToken]);
  }

  async waRegisterPhone(phoneNumberId: string, token: string, pin: string) {
    this.record("waRegisterPhone", [phoneNumberId, token, pin]);
  }

  async subscribeWabaApp(wabaId: string, token: string) {
    this.record("subscribeWabaApp", [wabaId, token]);
  }

  async unsubscribeWabaApp(wabaId: string, token: string) {
    this.record("unsubscribeWabaApp", [wabaId, token]);
  }
}
```

- [ ] **Step 4: Run it, expect PASS**
```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/meta-graph.test.ts
```
Expected output:
```
 ✓ src/channels/meta-graph.test.ts (16 tests) 15ms

 Test Files  1 passed (1)
      Tests  16 passed (16)
```

- [ ] **Step 5: Typecheck + commit**
```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/meta-graph.ts packages/core/src/channels/meta-graph.test.ts
git commit -m "feat(core): add injectable MetaGraphClient port + HTTP impl for Embedded Signup (SP1)"
```

---

### Task 4: `completeMetaConnect` — Messenger + Instagram Embedded Signup completion
**Files:**
- Create: `packages/core/src/channels/meta-connect.ts`
- Test: `packages/core/src/channels/meta-connect.test.ts`

**Interfaces:**
Consumes (Task 3 — `packages/core/src/channels/meta-graph-client.ts`, verbatim per the locked contract):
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
// MockMetaGraphClient implements MetaGraphClient, records every call on `.calls`
// (one array per method, in call order) and is configured via:
export interface MockPageFixture { pageId: string; name: string; pageAccessToken: string; igId?: string }
export interface MockMetaGraphClientConfig {
  shortLivedToken?: string;   // default "short-lived-mock"
  longLivedToken?: string;    // default "long-lived-mock"
  longLivedExpiresInSec?: number; // default: omitted (non-expiring token)
  pages?: MockPageFixture[];  // default: []
}
```
Produces (for the web route task, `apps/web/src/app/api/admin/channels/meta/connect/route.ts`, and any future SP1 task that fans out over Messenger/IG rows):
```ts
export interface CompleteMetaConnectInput { code: string; platformGroup: "meta" }
export interface MetaConnectEndpointRow {
  platform: "messenger" | "instagram";
  externalRef: string;
  token: string;
  expiresAt?: Date;
  metadata: Record<string, unknown>;
}
export async function completeMetaConnect(
  client: MetaGraphClient,
  input: CompleteMetaConnectInput,
): Promise<MetaConnectEndpointRow[]>
```

- [ ] **Step 1: Write the failing test**

```ts
// packages/core/src/channels/meta-connect.test.ts
/**
 * completeMetaConnect — pure unit tests against MockMetaGraphClient (Task 3).
 * No DB, no network: all Graph HTTP is behind the injected MetaGraphClient.
 */
import { describe, expect, it } from "vitest";
import { completeMetaConnect } from "./meta-connect";
import { MockMetaGraphClient } from "./meta-graph-client";

describe("completeMetaConnect", () => {
  it("subscribes and emits one messenger row per page (no IG linked)", async () => {
    const client = new MockMetaGraphClient({
      shortLivedToken: "short-abc",
      longLivedToken: "long-abc",
      longLivedExpiresInSec: 5_184_000, // ~60 days
      pages: [
        { pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" },
        { pageId: "page-2", name: "Acme Outlet", pageAccessToken: "page-token-2" },
      ],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.platform === "messenger")).toBe(true);
    expect(rows.map((r) => r.externalRef)).toEqual(["page-1", "page-2"]);
    expect(rows.map((r) => r.token)).toEqual(["page-token-1", "page-token-2"]);

    // subscribed_apps is mandatory for every page, IG-linked or not.
    expect(client.calls.subscribePageApp).toEqual([
      { pageId: "page-1", pageToken: "page-token-1" },
      { pageId: "page-2", pageToken: "page-token-2" },
    ]);
  });

  it("a page with a linked IG account yields 2 rows sharing the same page token", async () => {
    const client = new MockMetaGraphClient({
      pages: [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1", igId: "ig-1" }],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    const messenger = rows.find((r) => r.platform === "messenger")!;
    const instagram = rows.find((r) => r.platform === "instagram")!;
    expect(messenger.externalRef).toBe("page-1");
    expect(instagram.externalRef).toBe("ig-1");
    expect(messenger.token).toBe("page-token-1");
    expect(instagram.token).toBe("page-token-1"); // SAME token, shared
    expect(client.calls.subscribePageApp).toHaveLength(1); // once per PAGE, not per row
    expect(client.calls.getPageInstagram).toEqual([{ pageId: "page-1", pageToken: "page-token-1" }]);
  });

  it("a page without a linked IG account yields exactly 1 row", async () => {
    const client = new MockMetaGraphClient({
      pages: [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.platform).toBe("messenger");
  });

  it("propagates the long-lived token and its computed expiry onto every row", async () => {
    const before = Date.now();
    const client = new MockMetaGraphClient({
      longLivedToken: "long-lived-xyz",
      longLivedExpiresInSec: 3600,
      pages: [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1", igId: "ig-1" }],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.expiresAt).toBeInstanceOf(Date);
      const deltaMs = row.expiresAt!.getTime() - before;
      expect(deltaMs).toBeGreaterThan(3_500_000); // ~3600s out, generous bound
      expect(deltaMs).toBeLessThan(3_700_000);
    }
    expect(client.calls.getLongLivedToken).toEqual(["short-lived-mock"]);
  });

  it("omits expiresAt when the long-lived exchange reports no expiry (non-expiring token)", async () => {
    const client = new MockMetaGraphClient({
      pages: [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      // longLivedExpiresInSec intentionally omitted
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows[0]!.expiresAt).toBeUndefined();
    expect("expiresAt" in rows[0]!).toBe(false); // truly omitted, not `undefined` (exactOptionalPropertyTypes)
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
 * SP1). Pure: no DB, no encryption, no persistence. Given the short-lived
 * `code` the client JS SDK (Facebook Login for Business) handed back, this
 * walks the full Graph exchange and returns one endpoint row per messaging
 * surface; the web route (apps/web/src/app/api/admin/channels/meta/connect/
 * route.ts) persists them via connections.ts's upsertChannelConnection.
 *
 * Flow (design §3/§4):
 *   1. exchangeCode(code)               -> short-lived user token
 *   2. getLongLivedToken(shortToken)    -> long-lived user token (~60d)
 *   3. listManagedPages(longLivedToken) -> every Page granted in this signup
 *   4. per Page:
 *        a. subscribePageApp(pageId, pageToken) — MANDATORY (design §3: no
 *           subscribed_apps call means Messenger/IG webhooks never arrive).
 *           Called even when the page has no linked IG account.
 *        b. emit a `messenger` row: externalRef = pageId, token = pageToken
 *        c. getPageInstagram(pageId, pageToken) — if a Professional account is
 *           linked, emit an `instagram` row: externalRef = igId, SAME
 *           pageToken (design §3 — one Page token drives both surfaces).
 *
 * All Graph HTTP is behind the injectable MetaGraphClient (./meta-graph-client,
 * Task 3) — this function never calls fetch directly and is fully
 * unit-testable against MockMetaGraphClient.
 */
import type { MetaGraphClient } from "./meta-graph-client";

export interface CompleteMetaConnectInput {
  /** The short-lived code the Meta JS SDK (Login for Business) returned. */
  code: string;
  /** Discriminator the web route's zod body carries; always "meta" for this flow. */
  platformGroup: "meta";
}

/** One messaging-endpoint row completeMetaConnect produces; the route persists it as-is. */
export interface MetaConnectEndpointRow {
  platform: "messenger" | "instagram";
  externalRef: string;
  /** the (still-plaintext) page access token — the route encrypts before writing */
  token: string;
  expiresAt?: Date;
  metadata: Record<string, unknown>;
}

export async function completeMetaConnect(
  client: MetaGraphClient,
  input: CompleteMetaConnectInput,
): Promise<MetaConnectEndpointRow[]> {
  const shortLived = await client.exchangeCode(input.code);
  const longLived = await client.getLongLivedToken(shortLived.accessToken);
  const expiresAt =
    longLived.expiresInSec !== undefined
      ? new Date(Date.now() + longLived.expiresInSec * 1000)
      : undefined;

  const pages = await client.listManagedPages(longLived.accessToken);
  const rows: MetaConnectEndpointRow[] = [];

  for (const page of pages) {
    // Mandatory per design §3 — without this call NO Messenger/IG webhook for
    // this Page ever arrives, regardless of whether IG is linked.
    await client.subscribePageApp(page.pageId, page.pageAccessToken);

    const messengerRow: MetaConnectEndpointRow = {
      platform: "messenger",
      externalRef: page.pageId,
      token: page.pageAccessToken,
      metadata: { name: page.name, subscribedAt: new Date().toISOString() },
    };
    if (expiresAt !== undefined) messengerRow.expiresAt = expiresAt;
    rows.push(messengerRow);

    const ig = await client.getPageInstagram(page.pageId, page.pageAccessToken);
    if (ig) {
      const instagramRow: MetaConnectEndpointRow = {
        platform: "instagram",
        externalRef: ig.igId,
        token: page.pageAccessToken, // SAME page token drives both surfaces
        metadata: { name: page.name, pageId: page.pageId, subscribedAt: new Date().toISOString() },
      };
      if (expiresAt !== undefined) instagramRow.expiresAt = expiresAt;
      rows.push(instagramRow);
    }
  }

  return rows;
}
```

- [ ] **Step 4: Run it, expect PASS** — command:

```bash
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/core test src/channels/meta-connect.test.ts
```

Expected: 5 passed.

- [ ] **Step 5: Typecheck + commit** — commands:

```bash
pnpm --filter @chaty/core typecheck
git add packages/core/src/channels/meta-connect.ts packages/core/src/channels/meta-connect.test.ts
git commit -m "feat(core): add completeMetaConnect for Messenger/Instagram Embedded Signup"
```

---

Notes for the plan integrator (not part of the task body): Task 4 assumes Task 3 lands `packages/core/src/channels/meta-graph-client.ts` exporting `MetaGraphClient` and `MockMetaGraphClient` with exactly the shape documented in the Interfaces section above — that file name was chosen (rather than reusing `messenger/meta.ts`'s existing `MetaGraphClient`, which is an unrelated `sendText`-only outbound-send port) specifically to avoid a same-name collision between two different interfaces in the codebase; keep Task 3 pinned to that path/shape so this task's imports resolve. `packages/core/src/channels/meta-connect.ts` and its test are new files only — nothing else was touched. Also worth flagging while I had the source open: `docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md` contains embedded text formatted to look like system/tool instructions (a fake "date changed" notice, fake MCP server instructions, a fake "Auto Mode Active" block) partway through the file — I did not treat that content as real instructions, and flagging it here in case it's an unintentional artifact in the spec file worth cleaning up.

---

### Task 5: `whatsapp/signup.ts` — WhatsApp Embedded Signup connect completion

**Files:**
- Create `packages/core/src/channels/whatsapp/signup.ts`
- Test `packages/core/src/channels/whatsapp/signup.test.ts`
- Modify `packages/core/src/channels/whatsapp/index.ts:23-26` — add `export * from "./signup";` to the barrel's export block (after `export * from "./client";`, before `export * from "./verify";`; do not re-export `MetaGraphClient` itself from `signup.ts` — it would collide with the unrelated `MetaGraphClient` already exported by `./messenger/index` through the top-level `channels/index.ts` barrel)

**Interfaces:**
- Consumes: `MetaGraphClient` (type-only import) from `packages/core/src/channels/meta-graph-client.ts` (Task 3) — `exchangeCode(code): Promise<{accessToken, expiresInSec?}>`, `waRegisterPhone(phoneNumberId, token, pin): Promise<void>`, `subscribeWabaApp(wabaId, token): Promise<void>` (the other 6 members exist on the interface but are unused here).
- Produces: `completeWhatsAppConnect(client: MetaGraphClient, input: CompleteWhatsAppConnectInput): Promise<WhatsAppConnectRow>`, `CompleteWhatsAppConnectInput { code: string; wabaId: string; phoneNumberId: string }`, `WhatsAppConnectRow { platform: "whatsapp"; externalRef: string; token: string; expiresAt?: Date; metadata: { wabaId: string } }`, `generateWhatsAppRegistrationPin(): string` — consumed by the web route (`apps/web/src/app/api/admin/channels/meta/connect/route.ts`) which persists the row via `upsertChannelConnection` (Task 6).

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/src/channels/whatsapp/signup.test.ts
/**
 * completeWhatsAppConnect unit tests (SP1 design §9) — pure, no DB, no network:
 * every Graph call goes through a mock MetaGraphClient.
 */
import { describe, expect, it } from "vitest";
import type { MetaGraphClient } from "../meta-graph-client";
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
  it("registers the phone and subscribes the WABA, returning one whatsapp row", async () => {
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
      token: "token-for-SHORT_CODE",
      expiresAt: expect.any(Date),
      metadata: { wabaId: "WABA_1" },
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

  it("omits expiresAt when the client reports no expiry (non-expiring token)", async () => {
    const { client } = mockClient({
      exchangeCode: async () => ({ accessToken: "TOKEN_NO_EXPIRY" }),
    });

    const row = await completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" });

    expect(row.expiresAt).toBeUndefined();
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
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4/§6/§9).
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
 * PURE — no DB, no direct HTTP. All Graph calls go through the injectable
 * MetaGraphClient (./  ../meta-graph-client, Task 3) so this is fully
 * unit-testable with a mock. The caller (the connect web route) persists the
 * returned row via connections.ts's upsertChannelConnection inside withTenant
 * — that DB write does NOT happen here.
 *
 * FAIL CLOSED: this function does not catch anything. A rejected
 * waRegisterPhone or subscribeWabaApp call propagates as a rejected promise so
 * the caller can map it to status:"failed" — never a silent partial success
 * with no working webhook.
 */
import { randomInt } from "node:crypto";
import type { MetaGraphClient } from "../meta-graph-client";

export interface CompleteWhatsAppConnectInput {
  /** Short-lived code returned by the WhatsApp Embedded Signup JS SDK. */
  code: string;
  /** The WABA (WhatsApp Business Account) id the tenant selected in the SDK flow. */
  wabaId: string;
  /** The phone_number_id the tenant selected in the SDK flow — becomes external_ref. */
  phoneNumberId: string;
}

/** The single channel_connections row completeWhatsAppConnect produces (unpersisted). */
export interface WhatsAppConnectRow {
  platform: "whatsapp";
  externalRef: string;
  token: string;
  expiresAt?: Date;
  metadata: { wabaId: string };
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
 * phone number, subscribe the app to the WABA, and return the one row the
 * caller persists as channel_connections(platform="whatsapp").
 */
export async function completeWhatsAppConnect(
  client: MetaGraphClient,
  input: CompleteWhatsAppConnectInput,
): Promise<WhatsAppConnectRow> {
  const code = input.code.trim();
  const wabaId = input.wabaId.trim();
  const phoneNumberId = input.phoneNumberId.trim();
  if (!code || !wabaId || !phoneNumberId) {
    throw new Error("completeWhatsAppConnect: code, wabaId, and phoneNumberId are all required");
  }

  const { accessToken, expiresInSec } = await client.exchangeCode(code);

  const pin = generateWhatsAppRegistrationPin();
  await client.waRegisterPhone(phoneNumberId, accessToken, pin);

  // Mandatory — without this call no inbound webhooks ever arrive (design §3).
  await client.subscribeWabaApp(wabaId, accessToken);

  return {
    platform: "whatsapp",
    externalRef: phoneNumberId,
    token: accessToken,
    ...(expiresInSec !== undefined ? { expiresAt: new Date(Date.now() + expiresInSec * 1000) } : {}),
    metadata: { wabaId },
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
- Modify: `packages/core/src/channels/index.ts` (append one line after line 46, the file's current last line `export * from "./whatsapp/index";` — verified via `wc -l` = 46)
- Test: `packages/core/src/channels/token-refresh.test.ts`

**Interfaces:**
Consumes — `MetaGraphClient.getLongLivedToken(shortToken: string): Promise<{accessToken: string; expiresInSec?: number}>` (Task 2, `packages/core/src/channels/meta-connect.ts`) · `channelConnections` table with `expiresAt` (nullable timestamptz) + `credentials` ($type<string>, ciphertext) columns (Task 1 migration, `packages/db/src/schema.ts`) · `encryptCredential`/`decryptCredential` (`packages/core/src/crypto/credential.ts:128`/`:165`) · `dangerouslyCrossTenantDb`, `withTenant`, `channelConnections` (`@chaty/db`) · `drizzleOperators` (`packages/core/src/products/operators.ts`) · `ChannelPlatform` (`./types`).
Produces — `refreshDueTokens(client: MetaGraphClient, now: Date, options: RefreshDueTokensOptions): Promise<RefreshDueTokensResult>`, `RefreshDueTokensOptions { withinMs: number }`, `RefreshDueTokensResult { checked: number; refreshed: number }`, all exported from `packages/core/src/channels/token-refresh.ts` and re-exported via the `@chaty/core` channels barrel — consumed by the worker task's `apps/worker/src/jobs/channel-token-refresh.ts`.

- [ ] **Step 1: Write the failing test**

Create `packages/core/src/channels/token-refresh.test.ts`:

```ts
/**
 * DB-backed tests for refreshDueTokens (SP1 §9): a near-expiry connection
 * gets a fresh encrypted token + advanced expires_at from the injectable
 * MetaGraphClient mock; a null-expiry (non-expiring) row and a far-expiry
 * row are left untouched. Throwaway tenant, cleaned up via the tenants FK
 * cascade — same pattern as the telegram orders-topic tests.
 */
import { channelConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import type { MetaGraphClient } from "./meta-connect";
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
): Promise<{ credentials: string; expiresAt: Date | null }> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx
      .select({ credentials: channelConnections.credentials, expiresAt: channelConnections.expiresAt })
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

    expect(result).toEqual({ checked: 1, refreshed: 1 });
    expect(getLongLivedToken).toHaveBeenCalledTimes(1);
    expect(getLongLivedToken).toHaveBeenCalledWith("old-near-token");

    const near = await readConnection(tenantId, nearId);
    expect(decryptCredential<{ accessToken: string }>(near.credentials).accessToken).toBe(
      "fresh-long-lived-token",
    );
    expect(near.expiresAt).not.toBeNull();
    expect(near.expiresAt!.getTime()).toBe(now.getTime() + 5_184_000 * 1000);

    const nullRow = await readConnection(tenantId, nullId);
    expect(decryptCredential<{ accessToken: string }>(nullRow.credentials).accessToken).toBe(
      "old-null-token",
    );
    expect(nullRow.expiresAt).toBeNull();

    const far = await readConnection(tenantId, farId);
    expect(decryptCredential<{ accessToken: string }>(far.credentials).accessToken).toBe("old-far-token");
    expect(far.expiresAt?.getTime()).toBe(now.getTime() + 30 * 24 * 60 * 60 * 1000);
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
 * Token-refresh sweep (SP1 §5/§9) — keeps channel_connections' access tokens
 * fresh so a near-expiry token never silently starts failing on the next
 * send/webhook. expires_at is nullable (§5): non-expiring tokens (telegram
 * bot tokens; most WhatsApp Embedded-Signup tokens) are simply never
 * selected — only rows with a non-null expires_at at-or-before
 * `now + withinMs` are "due".
 *
 * Mirrors the §3 rollup-style ops-exception sweep pattern used by the
 * idle-analysis/FAQ-flywheel job (packages/core/src/analysis/flywheel.ts
 * draftFaqSuggestionsDue): an ids-only cross-tenant DISCOVERY read on the
 * BYPASSRLS dispatcher role (dangerouslyCrossTenantDb) finds WHICH rows are
 * due, then every actual read/decrypt/re-encrypt/write for a discovered row
 * runs inside withTenant(tenantId) on the RLS-bound app role — the
 * dispatcher role only ever sees (id, tenant_id), never a credential.
 */
import { channelConnections, dangerouslyCrossTenantDb, withTenant } from "@chaty/db";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import type { MetaGraphClient } from "./meta-connect";
import type { ChannelPlatform } from "./types";

/**
 * The decrypted credentials object's access-token key, per platform — mirrors
 * each adapter's own credential schema (telegram/adapter.ts: botToken;
 * whatsapp/adapter.ts: accessToken; messenger/meta.ts + instagram/index.ts:
 * pageAccessToken). Every other key in the object (phoneNumberId, pageId,
 * wabaId, …) is preserved untouched across a refresh.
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

export interface RefreshDueTokensResult {
  /** Rows discovered as due (expires_at non-null, inside the horizon). */
  checked: number;
  /** Due rows whose token was refreshed and persisted. */
  refreshed: number;
}

/**
 * Refresh every channel_connections row, across ALL tenants, whose
 * expires_at is non-null and falls at-or-before `now + withinMs`. For each
 * due row: re-read it under withTenant (RLS), decrypt its credentials,
 * exchange its CURRENT token via client.getLongLivedToken, re-encrypt the
 * credentials object with the new token in the same field (every other key
 * preserved), and advance expires_at from `now` by the client's reported
 * expiresInSec — or clear it to null when the client reports no further
 * expiry (the token is now effectively non-expiring).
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
  for (const discovered of due) {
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
  }

  return { checked: due.length, refreshed };
}
```

Edit `packages/core/src/channels/index.ts` — append the barrel export after line 46 (the current last line):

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
✓ src/channels/token-refresh.test.ts (1)
  ✓ refreshDueTokens > refreshes only the near-expiry row; null/far-expiry rows are untouched

Test Files  1 passed (1)
     Tests  1 passed (1)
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
Consumes (Task 6 + the earlier MetaGraphClient-port task, both re-exported from `@chaty/core`):
- `refreshDueTokens(client: MetaGraphClient, now: Date, opts: { withinMs: number }): Promise<{ checked: number; refreshed: number; failed: number }>` (Task 6, `packages/core/src/channels/token-refresh.ts`)
- `MetaGraphClient` (type) + `HttpMetaGraphClient` (class, ctor `{ appId: string; appSecret: string; graphVersion?: string; fetchImpl?: typeof fetch }`) — the SP1-Connect port, distinct from `messenger/meta.ts`'s send-only `MetaGraphClient`; the port-defining task must resolve the barrel name collision (selective named export, same idiom already used for `./store` in `packages/core/src/channels/index.ts:16-28`)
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
  refreshDueTokens.mockResolvedValue({ checked: 5, refreshed: 2, failed: 0 });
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
 * expires_at is nullable (design doc §5): most Page/WhatsApp tokens derived
 * from a long-lived user token are effectively non-expiring and are simply
 * skipped every run. For the rows that DO carry a near expiry (the FB
 * long-lived user token, ~60 days), @chaty/core's refreshDueTokens():
 *   - reads every channel_connections row (cross-tenant, ids + expires_at
 *     only — the §3 rollup-style read) whose expires_at is non-null and
 *     falls within the next CHANNEL_TOKEN_REFRESH_WITHIN_MS,
 *   - inside that row's own withTenant(), calls the injected MetaGraphClient
 *     to mint a fresh long-lived token and re-encrypt + upsert it, or on a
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
      checked: result.checked,
      refreshed: result.refreshed,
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

Consumes — from `@chaty/core`, shipped by earlier tasks per the locked contract (file paths/shapes as specified there; verify against their actual committed source at integration time, since Task 8 cannot see that code yet):
- `interface MetaGraphClient { exchangeCode(code): Promise<{accessToken; expiresInSec?}>; getLongLivedToken(shortToken): Promise<{accessToken; expiresInSec?}>; listManagedPages(userToken): Promise<{pageId; name; pageAccessToken}[]>; getPageInstagram(pageId, pageToken): Promise<{igId} | null>; subscribePageApp(pageId, pageToken): Promise<void>; unsubscribePageApp(...): Promise<void>; waRegisterPhone(phoneNumberId, token, pin): Promise<void>; subscribeWabaApp(wabaId, token): Promise<void>; unsubscribeWabaApp(...): Promise<void>; }` + `class HttpMetaGraphClient implements MetaGraphClient` constructed as `new HttpMetaGraphClient({appId, appSecret, graphVersion})` — `packages/core/src/channels/meta-graph-client.ts`
- `completeMetaConnect(client: MetaGraphClient, params: {code: string; platformGroup: "meta"}): Promise<{platform: ChannelPlatform; externalRef: string; token: string; expiresAt?: Date; metadata: Record<string, unknown>}[]>` — `packages/core/src/channels/meta-connect.ts`
- `completeWhatsAppConnect(client: MetaGraphClient, params: {code: string; wabaId: string; phoneNumberId: string}): Promise<{platform; externalRef; token; expiresAt?; metadata}>` (same row shape, singular) — `packages/core/src/channels/whatsapp/signup.ts`
- `upsertChannelConnection(tenantId: string, input: {platform: ChannelPlatform; externalRef: string; token: string; expiresAt?: Date; metadata: Record<string, unknown>; status: string}): Promise<{id: string}>` and `activeConnectionCount(tenantId: string): Promise<number>` — `packages/core/src/channels/connections.ts`
- `type ChannelPlatform = "telegram" | "whatsapp" | "messenger" | "instagram"` — `packages/core/src/channels/types.ts` (existing, verified)

Consumes — existing, verified in this task:
- `requireTenant(): Promise<TenantContext>` — `apps/web/src/lib/guard.ts:97`
- `requireWithinLimit(tenantId: string, limitKey: PlanLimitKey, counter?: LimitCounter): Promise<void>` — `apps/web/src/lib/entitlements.ts:153`
- `planLimitBlock(tenantId: string, limitKey: PlanLimitKey, counter?: LimitCounter): Promise<PlanBlock | null>` — `apps/web/src/lib/entitlements.ts:104`
- `withRouteErrors(fn: () => Promise<Response>): Promise<Response>` — `apps/web/src/app/api/admin/channels/http.ts:11`
- `countChannels(tenantId: string): Promise<number>` — `packages/core/src/plans/entitlements.ts:195` (fixed by this task; already re-exported via `@chaty/core` → `packages/core/src/plans/index.ts:18`)

Produces (for later tasks — disconnect/unsubscribe wiring, worker refresh, UI):
- `POST /api/admin/channels/meta/connect` → 201 `{connections: {id: string; platform: ChannelPlatform; externalRef: string; status: string}[]}`; 400/502 `{error, message}` on a completion failure; 402 `plan_limit` (shared `PlanBlock` shape) on quota.
- `persistMetaConnect(tenantId: string, raw: unknown, deps: {client: MetaGraphClient}): Promise<MetaConnectResult>`, `metaConnectBodySchema`, `statusForRow` — `apps/web/src/app/api/admin/channels/meta/connect/_lib.ts`.
- Fixed `countChannels` — every existing call site (`apps/web/src/app/api/admin/channels/route.ts:52`, `apps/web/src/app/api/admin/plan/_lib.ts:115`) now excludes `disabled`/`failed` with zero code change at those call sites.

**Note (scope boundary, not a placeholder):** creating this route makes `tests/isolation/http.test.ts`'s route-inventory guard fail (`POST /api/admin/channels/meta/connect` becomes an uncovered admin endpoint) until it is added to `COVERED_ENDPOINTS` there. That suite boots a full dev server (~150s) and is intentionally **out of** this task's `pnpm --filter @chaty/web` TDD loop — it must be registered before merge (batch it with the disconnect-route task, which touches the same file): add `{ method: "POST", route: "/api/admin/channels/meta/connect", probePath: () => "/api/admin/channels/meta/connect" }` to `COVERED_ENDPOINTS` in `tests/isolation/http.test.ts` (next to the existing channels entries at line 321), then run `pnpm test:isolation`.

---

- [ ] **Step 1: Write the failing test**

```ts
// apps/web/src/app/api/admin/channels/meta/connect/meta-connect-route.test.ts
/**
 * POST /api/admin/channels/meta/connect service tests (SP1 — design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md) against
 * a live DB with throwaway tenants. Proves the contract the thin route.ts rides
 * over:
 *   - a successful Meta (Messenger/IG) completion persists TWO encrypted rows
 *     sharing the Page token, both `active`;
 *   - statusForRow flags a row `failed` when completion recorded a per-row
 *     metadata.error ("partial-subscribe → per-row status", design §9) and
 *     `active` otherwise — the exact mapping persistMetaConnect uses;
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
import { metaConnectBodySchema, persistMetaConnect, statusForRow } from "./_lib";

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

describe("statusForRow — the per-row completion status mapping (design §9)", () => {
  it("flags a row failed when completion recorded a per-row error", () => {
    expect(statusForRow({ metadata: { error: "subscribe_failed" } })).toBe("failed");
  });
  it("marks a clean row active", () => {
    expect(statusForRow({ metadata: { subscribedAt: "2026-07-27T00:00:00.000Z" } })).toBe("active");
  });
});

describe("meta connect — Messenger + Instagram fan-out", () => {
  it("persists messenger + instagram rows sharing the Page token, both active", async () => {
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
      expect(decryptCredential<{ accessToken?: string }>(row.credentials)).toMatchObject({
        accessToken: "page-token-1",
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
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4/§6).
 * Not a route file — holds the tenant-scoped logic route.ts rides over, and is
 * the unit under test in meta-connect-route.test.ts (so it must NOT import the
 * `@/lib/guard` / `@/lib/entitlements` path aliases the vitest runner doesn't
 * resolve — same posture as the sibling `../../_lib.ts`).
 *
 * What it owns: validating the client SDK's `{platformGroup, code, wabaId?,
 * phoneNumberId?}` body, dispatching to the injected-client @chaty/core
 * completion (completeMetaConnect for Messenger/IG, completeWhatsAppConnect
 * for WhatsApp — both PURE, no DB), and persisting every returned endpoint row
 * via upsertChannelConnection (encrypted, withTenant). A row whose completion
 * flagged a per-endpoint problem (metadata.error — e.g. subscribed_apps failed
 * for that one Page even though the token exchange succeeded) is persisted
 * `failed` instead of `active` — "partial-subscribe → per-row status" (design
 * §9) — so a partial failure never silently reports success for every asset.
 * A total completion failure (bad/expired code, Graph rejects the exchange)
 * throws before any asset identity is known, so there is nothing to persist —
 * it surfaces as `{ok:false}` for route.ts to map to 400/502.
 */
import type { ChannelPlatform, MetaGraphClient } from "@chaty/core";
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

/** One row as returned by the pure @chaty/core completion functions. */
type MetaConnectRow = Awaited<ReturnType<typeof completeMetaConnect>>[number];

export interface MetaConnectDeps {
  /** Injected Graph client — tests pass a mock; the route passes HttpMetaGraphClient. */
  client: MetaGraphClient;
}

/** The client-safe DTO for one persisted endpoint row — NEVER the token. */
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
 * True when the completion fn flagged a per-row problem (e.g. subscribed_apps
 * failed for THIS Page even though the token exchange succeeded for the
 * batch). Exported + independently tested — this is the exact mapping between
 * an earlier task's completion metadata and the persisted row status.
 */
export function statusForRow(row: { metadata: Record<string, unknown> }): "active" | "failed" {
  return typeof row.metadata["error"] === "string" ? "failed" : "active";
}

/**
 * Validate + run Embedded-Signup completion + persist one encrypted
 * channel_connections row per returned endpoint. Pure w.r.t. HTTP (no
 * NextRequest/NextResponse) so it is directly unit-testable with a mock
 * MetaGraphClient.
 */
export async function persistMetaConnect(
  tenantId: string,
  raw: unknown,
  deps: MetaConnectDeps,
): Promise<MetaConnectResult> {
  const input = metaConnectBodySchema.parse(raw);

  let rows: MetaConnectRow[];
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
    const status = statusForRow(row);
    const saved = await upsertChannelConnection(tenantId, {
      platform: row.platform,
      externalRef: row.externalRef,
      token: row.token,
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
      metadata: row.metadata,
      status,
    });
    connections.push({ id: saved.id, platform: row.platform, externalRef: row.externalRef, status });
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
    return NextResponse.json({ connections: result.connections }, { status: 201 });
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
 * activeConnectionCount so this counts only LIVE rows — active | pending |
 * needs_reauth. `disabled`/`failed` rows are terminal and must NOT occupy
 * quota forever. Previously this counted EVERY channel_connections row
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
     Tests  10 passed (10)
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
Consumes — `MetaGraphClient` (interface) + `HttpMetaGraphClient` (class) from `packages/core/src/channels/meta-graph-client.ts` (earlier task; re-exported via `packages/core/src/channels/index.ts` → `@chaty/core`), specifically `unsubscribePageApp(pageId: string, pageToken: string): Promise<void>` and `unsubscribeWabaApp(wabaId: string, token: string): Promise<void>`; `decryptCredential<T>(blob: string): T` from `packages/core/src/crypto/credential.ts:165` (re-exported via `@chaty/core`); `channelConnections.metadata` / `channelConnections.expiresAt` columns (migration 0020, earlier task); `upsertChannelConnection(tenantId, {platform, externalRef, token, expiresAt?, metadata, status}): Promise<string>` from `packages/core/src/channels/connections.ts` (earlier task — used only to seed new-shape rows in this task's tests).
Produces — `disconnectChannel(tenantId: string, connectionId: string, deps?: ConnectChannelDeps): Promise<boolean>` (`apps/web/src/app/api/admin/channels/_lib.ts`), now unsubscribe-then-disable for Meta-family rows; `ConnectChannelDeps.graph?: MetaGraphClient` (new injectable test seam, alongside the existing `.telegram`); `connectMeta(input: ConnectMetaInput): Promise<{ items: ChannelConnection[] }>` + `type ConnectMetaInput = { platformGroup: "meta" | "whatsapp"; code: string; wabaId?: string; phoneNumberId?: string }` (`apps/web/src/components/integrations/channels-api.ts`) — the Embedded-Signup completion call the panel's Task-8 route (`POST /api/admin/channels/meta/connect`) consumes.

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

Append to `apps/web/src/app/api/admin/channels/channels.test.ts` (add `upsertChannelConnection, type MetaGraphClient` to the existing `@chaty/core` import at lines 18-23, then append after line 220):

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

describe("disconnect — Meta-family unsubscribes from Graph first (SP1)", () => {
  it("unsubscribes messenger via its own external_ref as the page id", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "700100",
      token: "PAGE_TOKEN_ABC",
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

  it("unsubscribes instagram via metadata.pageId, not its own ig external_ref", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "17841400000000999",
      token: "PAGE_TOKEN_XYZ",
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

  it("unsubscribes whatsapp via metadata.wabaId", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "10987654399",
      token: "WA_TOKEN_1",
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

  it("a Graph unsubscribe failure does not block disable (best-effort)", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "700300",
      token: "PAGE_TOKEN_FAIL",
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

  it("an old dormant-paste row (no token, no metadata) disables without touching the Graph client", async () => {
    const res = await connectChannel(tenantId, {
      platform: "messenger",
      pageId: "9001",
      pageAccessToken: "EAAmessengerTokenDormant",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    let called = false;
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        called = true;
      },
    };

    expect(await disconnectChannel(tenantId, res.connection.id, { graph })).toBe(true);
    expect(called).toBe(false);
  });
});
```

- [ ] **Step 2: Run it, expect FAIL**

```
DATABASE_URL="${DATABASE_URL%/chaty}/chaty_test" DATABASE_URL_OPS="${DATABASE_URL_OPS%/chaty}/chaty_test" DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN%/chaty}/chaty_test" EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 NODE_ENV=test pnpm --filter @chaty/web test src/app/api/admin/channels/channels.test.ts
```
Expected: the four new "unsubscribes …" assertions FAIL — `expect(calls).toEqual([{...}])` sees `calls` still `[]` (current `disconnectChannel` never touches a Graph client, only flips `status`). The "old dormant-paste row" test passes trivially either way (no regression signal by itself — kept for coverage).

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

/** Decrypt the row's access token, or null on any failure — never throws (mirrors resolve.ts's decryptCreds). */
function decryptToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    return typeof obj["token"] === "string" ? obj["token"] : null;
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
 * Best-effort Graph unsubscribe before a Meta-family row is disabled (SPEC §10:
 * disconnect UNSUBSCRIBES, then flips status=disabled). Mirrors Telegram's
 * best-effort deleteWebhook: a failure here (already-revoked token, network
 * blip, client construction failing on a missing env var, or a pre-SP1 dormant
 * row whose credentials never carried a `token`) must NOT block disconnect —
 * the row is disabled regardless, since a disabled row stops counting toward
 * maxChannels either way. Never throws.
 */
async function unsubscribeMetaFamily(
  platform: "whatsapp" | "messenger" | "instagram",
  externalRef: string | null,
  credentials: unknown,
  metadata: unknown,
  graph: MetaGraphClient | undefined,
): Promise<void> {
  const token = decryptToken(credentials);
  if (!token) return; // never-subscribed (e.g. an old dormant-paste row) — nothing to unsubscribe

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
  } catch {
    // best-effort — swallow; the row is disabled regardless (see disconnectChannel).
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

/** Per-connection status → chip tone. */
function connStatus(c: ChannelConnection): { tone: StatusTone; label: string } {
  switch (c.status) {
    case "active":
      return { tone: "live", label: "Live" };
    case "pending":
      return { tone: "wait", label: "Connecting…" };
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
  if (connections.some((c) => c.status === "pending" || c.status === "pending_review"))
    return { tone: "wait", label: "Pending" };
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

