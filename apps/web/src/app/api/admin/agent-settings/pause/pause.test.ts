/**
 * Agent pause/resume tests (SPEC §15.2 Settings danger zone). Live DB with a
 * throwaway tenant. Proves the dedicated privileged write flips agent_paused
 * both ways and never disturbs the rest of the row (name / public_key / settings).
 */
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import { setAgentPaused } from "./_lib";

const createdTenantIds: string[] = [];

async function createTenant(): Promise<typeof tenants.$inferSelect> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Pause ${suffix}`,
      slug: `pause-test-${suffix}`,
      publicKey: `pk_test_pause_${suffix}`,
      settings: { tone: "warm" },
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

describe("setAgentPaused", () => {
  it("pauses and resumes without touching other fields", async () => {
    const created = await createTenant();
    expect(created.agentPaused).toBe(false);

    const paused = await setAgentPaused(created.id, true);
    expect(paused.agentPaused).toBe(true);
    expect(paused.name).toBe(created.name);
    expect(paused.publicKey).toBe(created.publicKey);
    expect((paused.settings as Record<string, unknown>).tone).toBe("warm");

    const resumed = await setAgentPaused(created.id, false);
    expect(resumed.agentPaused).toBe(false);
  });
});
