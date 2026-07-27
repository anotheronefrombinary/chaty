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
