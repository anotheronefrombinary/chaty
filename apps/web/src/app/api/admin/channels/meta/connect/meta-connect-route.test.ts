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
