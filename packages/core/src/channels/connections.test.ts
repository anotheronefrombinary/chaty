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
  listOccupyingConnectionRefs,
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

  it("whole-branch review fix (Important — no-downgrade): a `failed` upsert for an EXISTING active row leaves it byte-for-byte untouched (status/credentials/metadata/expiresAt)", async () => {
    const tenantId = await makeTenant();
    const expiresAt = null;
    const first = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "page-live",
      credentials: { pageId: "page-live", pageAccessToken: "good-token" },
      expiresAt,
      metadata: { name: "Live Page", subscribedAt: "2026-07-01T00:00:00Z" },
      status: "active",
    });

    const second = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "page-live",
      // A DIFFERENT (unsubscribed) token from the failed retry — must NOT land.
      credentials: { pageId: "page-live", pageAccessToken: "unsubscribed-token" },
      expiresAt,
      metadata: { name: "Live Page", error: "mock: subscribed_apps rejected for this Page" },
      status: "failed",
    });
    expect(second).toBe(first); // same row, not a new one

    const row = await readConnection(tenantId, first);
    expect(row!.status).toBe("active"); // NOT downgraded to "failed"
    expect(row!.metadata).toEqual({ name: "Live Page", subscribedAt: "2026-07-01T00:00:00Z" }); // untouched
    const creds = decryptCredential<MetaChannelCredentials>(row!.credentials);
    expect(creds.pageAccessToken).toBe("good-token"); // original credentials preserved, not the failed token
  });

  it("whole-branch review fix (no-downgrade guard does not block the legitimate pending_review -> active upgrade or a normal active -> active token rotation)", async () => {
    const tenantId = await makeTenant();
    await seedRawConnection(tenantId, "whatsapp", "phone-upgrade", "pending_review");

    const upgraded = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "phone-upgrade",
      credentials: { accessToken: "fresh-token", phoneNumberId: "phone-upgrade" },
      expiresAt: null,
      metadata: { wabaId: "waba-x" },
      status: "active",
    });
    const upgradedRow = await readConnection(tenantId, upgraded);
    expect(upgradedRow!.status).toBe("active"); // pending_review -> active upgrade still works

    const rotated = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "phone-upgrade",
      credentials: { accessToken: "rotated-token", phoneNumberId: "phone-upgrade" },
      expiresAt: null,
      metadata: { wabaId: "waba-x" },
      status: "active",
    });
    expect(rotated).toBe(upgraded);
    const rotatedRow = await readConnection(tenantId, rotated);
    const creds = decryptCredential<WhatsAppCredentials>(rotatedRow!.credentials);
    expect(creds.accessToken).toBe("rotated-token"); // normal token rotation still works
  });

  it("whole-branch review fix (no-downgrade guard does NOT apply to a `disabled` row — a failed retry may still overwrite it, it wasn't live anyway)", async () => {
    const tenantId = await makeTenant();
    await seedRawConnection(tenantId, "messenger", "page-disabled", "disabled");

    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "page-disabled",
      credentials: { pageId: "page-disabled", pageAccessToken: "retry-token" },
      expiresAt: null,
      metadata: { error: "mock: subscribed_apps rejected for this Page" },
      status: "failed",
    });
    const row = await readConnection(tenantId, id);
    expect(row!.status).toBe("failed");
  });
});

describe("listOccupyingConnectionRefs", () => {
  it("returns `${platform}:${externalRef}` for active|pending_review|needs_reauth rows, excludes disabled|failed", async () => {
    const tenantId = await makeTenant();
    await seedRawConnection(tenantId, "messenger", "page-a", "active");
    await seedRawConnection(tenantId, "whatsapp", "phone-b", "pending_review");
    await seedRawConnection(tenantId, "instagram", "ig-c", "needs_reauth");
    await seedRawConnection(tenantId, "messenger", "page-disabled", "disabled");
    await seedRawConnection(tenantId, "whatsapp", "phone-failed", "failed");

    const refs = await listOccupyingConnectionRefs(tenantId);
    expect(refs).toEqual(new Set(["messenger:page-a", "whatsapp:phone-b", "instagram:ig-c"]));
  });

  it("is tenant-scoped", async () => {
    const tenantA = await makeTenant();
    const tenantB = await makeTenant();
    await seedRawConnection(tenantA, "messenger", "page-a", "active");
    await seedRawConnection(tenantB, "messenger", "page-b", "active");

    expect(await listOccupyingConnectionRefs(tenantA)).toEqual(new Set(["messenger:page-a"]));
    expect(await listOccupyingConnectionRefs(tenantB)).toEqual(new Set(["messenger:page-b"]));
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
