/**
 * Widget public-key rotation tests (SPEC §15.2 Settings). Live DB with throwaway
 * tenants (mirrors widget.test.ts): each test provisions its own tenant and
 * deletes it after; seed data is never touched. Proves the rotation invalidates
 * the old key (installed embeds stop resolving) and reissues a resolvable new
 * one, preserving every other tenant field.
 */
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import { newPublicKey, regenerateTenantPublicKey } from "./_lib";

const createdTenantIds: string[] = [];

async function createTenant(
  settings: Record<string, unknown> = {},
): Promise<typeof tenants.$inferSelect> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Regen ${suffix}`,
      slug: `regen-test-${suffix}`,
      publicKey: `pk_test_regen_${suffix}`,
      settings,
    })
    .returning();
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return row;
}

afterAll(async () => {
  const { eq } = drizzleOperators();
  for (const id of createdTenantIds) {
    await getAppDb().delete(tenants).where(eq(tenants.id, id)).catch(() => {});
  }
  await closePools();
});

describe("newPublicKey", () => {
  it("returns a pk_live_ + 48 hex key, distinct per call", () => {
    const a = newPublicKey();
    const b = newPublicKey();
    expect(a).toMatch(/^pk_live_[0-9a-f]{48}$/);
    expect(b).toMatch(/^pk_live_[0-9a-f]{48}$/);
    expect(a).not.toBe(b);
  });
});

describe("regenerateTenantPublicKey", () => {
  it("invalidates the old key and reissues a new, resolvable one", async () => {
    const created = await createTenant({ tone: "warm", currency: "USD" });
    const oldKey = created.publicKey;

    const updated = await regenerateTenantPublicKey(created.id);
    expect(updated.publicKey).not.toBe(oldKey);
    expect(updated.publicKey).toMatch(/^pk_live_[0-9a-f]{48}$/);

    // Old key resolves nothing — every installed embed is invalidated.
    const byOld = await getAppDb().query.tenants.findFirst({
      where: (t, { eq }) => eq(t.publicKey, oldKey),
    });
    expect(byOld).toBeUndefined();

    // New key resolves back to the same tenant — reissued.
    const byNew = await getAppDb().query.tenants.findFirst({
      where: (t, { eq }) => eq(t.publicKey, updated.publicKey),
    });
    expect(byNew?.id).toBe(created.id);
  });

  it("preserves name, settings and agent_paused", async () => {
    const created = await createTenant({ tone: "warm", currency: "USD" });
    const updated = await regenerateTenantPublicKey(created.id);
    const settings = updated.settings as Record<string, unknown>;
    expect(updated.name).toBe(created.name);
    expect(settings.tone).toBe("warm");
    expect(settings.currency).toBe("USD");
    expect(updated.agentPaused).toBe(created.agentPaused);
  });
});
