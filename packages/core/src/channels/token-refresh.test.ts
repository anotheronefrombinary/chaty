/**
 * DB-backed tests for refreshDueTokens (SP1 §9, SHARED CONTRACT v2 C8): a
 * near-expiry connection gets a fresh encrypted token + advanced expires_at
 * from the injectable MetaGraphClient mock; a null-expiry (non-expiring) row
 * and a far-expiry row are left untouched; a Graph 190 on one due row flips
 * it to needs_reauth WITHOUT aborting the rest of the sweep. Throwaway
 * tenant, cleaned up via the tenants FK cascade — same pattern as the
 * telegram orders-topic tests.
 *
 * Code-review regression coverage (task-6-report.md "Review fixes"): one
 * test below uses `vi.mock("./connections", ...)` (the first mock in this
 * package — every other DB-backed test here runs against real Postgres) to
 * make markNeedsReauth itself fail for one row. That failure mode (a
 * transient DB error inside the needs_reauth recovery path) cannot be
 * triggered deterministically against real Postgres without racy
 * lock-timeout trickery, so a narrow, single-function mock is the more
 * reliable tool for proving the Important-defect guard actually holds. The
 * mock is scoped to markNeedsReauth only (`...actual` for everything else)
 * and defaults to delegating to the real implementation.
 */
import { channelConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { MetaGraphError, type MetaGraphClient } from "./meta-graph";
import { refreshDueTokens } from "./token-refresh";

// vi.hoisted: this state must exist before vi.mock's factory below runs
// (vitest hoists vi.mock calls above ordinary imports/top-level code).
const mocks = vi.hoisted(() => ({
  /** When set, the NEXT call to markNeedsReauth for this connection id throws instead of delegating. */
  poisonMarkNeedsReauthId: null as string | null,
}));

vi.mock("./connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./connections")>();
  return {
    ...actual,
    markNeedsReauth: async (tenantId: string, id: string): Promise<void> => {
      if (id === mocks.poisonMarkNeedsReauthId) {
        throw new Error("simulated markNeedsReauth failure (Important-defect regression test)");
      }
      return actual.markNeedsReauth(tenantId, id);
    },
  };
});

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

/** Minor-2 fixture: a messenger row, whose TOKEN_FIELD is `pageAccessToken` (not `accessToken`). */
async function seedMessengerConnection(
  tenantId: string,
  opts: { pageAccessToken: string; pageId: string; expiresAt: Date | null; externalRef: string },
): Promise<string> {
  const credentials = encryptCredential({ pageId: opts.pageId, pageAccessToken: opts.pageAccessToken });
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform: "messenger",
        credentials,
        externalRef: opts.externalRef,
        status: "active",
        expiresAt: opts.expiresAt,
      })
      .returning({ id: channelConnections.id });
    return row!.id;
  });
}

/**
 * Test hygiene: refreshDueTokens' discovery read is deliberately cross-tenant
 * (by design), so a row that a test deliberately leaves un-refreshed (a Graph
 * 190 / needs_reauth row whose expires_at is never advanced) would otherwise
 * stay "due" forever and leak into every later test's discovery in the same
 * suite run. Call this after asserting such a row's final state so it stops
 * being due.
 */
async function neutralizeExpiry(tenantId: string, id: string): Promise<void> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    await tx.update(channelConnections).set({ expiresAt: null }).where(eq(channelConnections.id, id));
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

afterEach(() => {
  // Never let a poisoned id leak from one test into the next.
  mocks.poisonMarkNeedsReauthId = null;
});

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
    const nearCreds = decryptCredential<{ accessToken: string; phoneNumberId: string }>(near.credentials);
    expect(nearCreds.accessToken).toBe("fresh-long-lived-token");
    // Minor 3: every other credential key (phoneNumberId) survives the refresh untouched.
    expect(nearCreds.phoneNumberId).toBe("555");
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

  it("a near-expiry row that is NOT status='active' (disabled/needs_reauth/failed) is excluded from discovery (Minor item 6)", async () => {
    const tenantId = await makeTenant();
    const now = new Date("2026-07-27T12:00:00Z");
    const withinMs = 24 * 60 * 60 * 1000;
    const nearExpiry = new Date(now.getTime() + 60 * 60 * 1000); // inside horizon

    const activeId = await seedConnection(tenantId, {
      accessToken: "active-token",
      expiresAt: nearExpiry,
      externalRef: "status-active-phone",
    });
    const statuses = ["disabled", "needs_reauth", "failed"] as const;
    const offStatusIds: string[] = [];
    for (const status of statuses) {
      const id = await seedConnection(tenantId, {
        accessToken: `${status}-token`,
        expiresAt: nearExpiry,
        externalRef: `status-${status}-phone`,
      });
      await withTenant(tenantId, (tx) =>
        tx.update(channelConnections).set({ status }).where(drizzleOperators().eq(channelConnections.id, id)),
      );
      offStatusIds.push(id);
    }

    const { client, getLongLivedToken } = mockClient("fresh-active-only-token");
    const result = await refreshDueTokens(client, now, { withinMs });

    // Only the status='active' row was discovered/refreshed — the
    // disabled/needs_reauth/failed rows never even entered the sweep (not
    // counted toward refreshed, needsReauth, OR failed).
    expect(result).toEqual({ refreshed: 1, needsReauth: 0, failed: 0 });
    expect(getLongLivedToken).toHaveBeenCalledTimes(1);
    expect(getLongLivedToken).toHaveBeenCalledWith("active-token");

    const active = await readConnection(tenantId, activeId);
    expect(decryptCredential<{ accessToken: string }>(active.credentials).accessToken).toBe(
      "fresh-active-only-token",
    );

    for (const [i, status] of statuses.entries()) {
      const row = await readConnection(tenantId, offStatusIds[i]!);
      expect(row.status).toBe(status);
      expect(decryptCredential<{ accessToken: string }>(row.credentials).accessToken).toBe(`${status}-token`);
      // These rows stay "due" forever (expires_at never advances off a
      // non-active status) — neutralize so they don't leak into later tests.
      await neutralizeExpiry(tenantId, offStatusIds[i]!);
    }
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

    // badId's expires_at was never advanced (the refresh failed) — it would
    // otherwise stay "due" forever and leak into later tests' cross-tenant
    // discovery (see neutralizeExpiry doc).
    await neutralizeExpiry(tenantId, badId);
  });

  it("refreshes a messenger row's pageAccessToken (not a generic accessToken/token key) and preserves pageId (Minor 2 + Minor 3)", async () => {
    const tenantId = await makeTenant();
    const now = new Date("2026-07-27T12:00:00Z");
    const withinMs = 24 * 60 * 60 * 1000;

    const pageRowId = await seedMessengerConnection(tenantId, {
      pageAccessToken: "old-page-token",
      pageId: "pg_123456",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000), // 1h out — inside horizon
      externalRef: "page-123456",
    });

    const { client, getLongLivedToken } = mockClient("fresh-page-token");
    const result = await refreshDueTokens(client, now, { withinMs });

    expect(result).toEqual({ refreshed: 1, needsReauth: 0, failed: 0 });
    expect(getLongLivedToken).toHaveBeenCalledWith("old-page-token");

    const row = await readConnection(tenantId, pageRowId);
    const creds = decryptCredential<Record<string, unknown>>(row.credentials);
    // Minor 2: the messenger/instagram branch of TOKEN_FIELD writes
    // pageAccessToken, not accessToken — previously only correct by inspection.
    expect(creds.pageAccessToken).toBe("fresh-page-token");
    expect(creds.accessToken).toBeUndefined();
    expect(creds.token).toBeUndefined();
    // Minor 3: every other credential key (pageId) survives the refresh untouched.
    expect(creds.pageId).toBe("pg_123456");
    expect(Object.keys(creds).sort()).toEqual(["pageAccessToken", "pageId"]);
    expect(row.expiresAt?.getTime()).toBe(now.getTime() + 5_184_000 * 1000);
  });

  it("markNeedsReauth itself failing for a Graph-190 row does not abort the sweep for other rows (Important-defect regression)", async () => {
    const tenantId = await makeTenant();
    const now = new Date("2026-07-27T12:00:00Z");
    const withinMs = 24 * 60 * 60 * 1000;

    const badId = await seedConnection(tenantId, {
      accessToken: "revoked-token-2",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      externalRef: "bad-phone-2",
    });
    const goodId = await seedConnection(tenantId, {
      accessToken: "good-token-2",
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      externalRef: "good-phone-2",
    });

    // markNeedsReauth's OWN withTenant transaction fails for badId — see the
    // vi.mock("./connections", ...) above. Before the Important fix this
    // exception escaped the per-row catch block and rejected refreshDueTokens
    // entirely, so goodId would never get refreshed (or the promise would
    // simply reject, failing assertion (a) below regardless of iteration
    // order).
    mocks.poisonMarkNeedsReauthId = badId;

    const getLongLivedToken = vi.fn(async (shortToken: string) => {
      if (shortToken === "revoked-token-2") {
        throw new MetaGraphError("Invalid OAuth access token", { code: 190 });
      }
      return { accessToken: "fresh-token-2", expiresInSec: 5_184_000 };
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

    // (a) the sweep must still resolve — not reject — despite the compound failure.
    const result = await refreshDueTokens(client, now, { withinMs });
    expect(result).toEqual({ refreshed: 1, needsReauth: 0, failed: 1 });
    expect(getLongLivedToken).toHaveBeenCalledTimes(2);

    // (b) the other due row was still processed (the sweep did not abort).
    const good = await readConnection(tenantId, goodId);
    expect(good.status).toBe("active");
    expect(decryptCredential<{ accessToken: string }>(good.credentials).accessToken).toBe("fresh-token-2");

    // The bad row: the Graph 190 fired, but markNeedsReauth's own write
    // failed too, so it never reached needs_reauth — it stays whatever it
    // was (active) and its stored token is untouched, and the failure is
    // visible via `failed`, never silently dropped.
    const bad = await readConnection(tenantId, badId);
    expect(bad.status).toBe("active");
    expect(decryptCredential<{ accessToken: string }>(bad.credentials).accessToken).toBe("revoked-token-2");

    // Same hygiene as the C8 test above — badId is still due; neutralize it.
    await neutralizeExpiry(tenantId, badId);
  });
});
