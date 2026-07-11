/**
 * Handoff-guidance tests (SPEC §15.2 Agent settings — "handoff rules"). The
 * schema unit is pure; the write is exercised against the live DB with a
 * throwaway tenant. Proves the strict whitelist (§5.4), that an empty string
 * clears the guidance, and that the settings merge preserves unrelated keys.
 */
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  HANDOFF_GUIDANCE_KEY,
  handoffPatchSchema,
  readHandoffGuidance,
  writeHandoffGuidance,
} from "./_lib";

const createdTenantIds: string[] = [];

async function createTenant(
  settings: Record<string, unknown> = {},
): Promise<typeof tenants.$inferSelect> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Handoff ${suffix}`,
      slug: `handoff-test-${suffix}`,
      publicKey: `pk_test_handoff_${suffix}`,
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

describe("handoffPatchSchema", () => {
  it("accepts guidance and trims it", () => {
    const r = handoffPatchSchema.safeParse({ guidance: "  Hand off for refunds.  " });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.guidance).toBe("Hand off for refunds.");
  });

  it("accepts an empty string (clears the guidance)", () => {
    expect(handoffPatchSchema.safeParse({ guidance: "" }).success).toBe(true);
  });

  it("rejects over-long guidance and smuggled keys (§5.4 strict)", () => {
    expect(handoffPatchSchema.safeParse({ guidance: "x".repeat(2001) }).success).toBe(false);
    expect(
      handoffPatchSchema.safeParse({ guidance: "ok", agent_paused: true }).success,
    ).toBe(false);
  });
});

describe("writeHandoffGuidance", () => {
  it("stores the guidance and preserves unrelated settings", async () => {
    const created = await createTenant({ tone: "warm" });
    const updated = await writeHandoffGuidance(created.id, "Hand off for complaints.");
    const settings = updated.settings as Record<string, unknown>;
    expect(settings[HANDOFF_GUIDANCE_KEY]).toBe("Hand off for complaints.");
    expect(settings.tone).toBe("warm");
    expect(readHandoffGuidance(settings)).toBe("Hand off for complaints.");
  });

  it("clears the guidance when given an empty string", async () => {
    const created = await createTenant({ [HANDOFF_GUIDANCE_KEY]: "old guidance" });
    const updated = await writeHandoffGuidance(created.id, "");
    expect(readHandoffGuidance(updated.settings as Record<string, unknown>)).toBe("");
  });
});
