/**
 * Nightly catalog-sync fan-out tests (SPEC §11.2). DB-free: the cross-tenant
 * discovery read and the enqueue seam are both injected, so this pins the
 * fan-out contract without touching the ops role.
 */
import { describe, expect, it } from "vitest";
import { runNightlyCatalogSweep, SYNC_NIGHTLY_CRON, type SweepDb } from "./sync.js";

const T1 = "78be47ff-cf03-4851-a797-61b75b178484";
const T2 = "11111111-2222-4333-8444-555555555555";
const C1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const C2 = "99999999-8888-4777-8666-555555555544";

function fakeDb(rows: unknown[]): { db: SweepDb; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    db: {
      execute: (query: string) => {
        queries.push(query);
        return Promise.resolve({ rows });
      },
    },
  };
}

describe("runNightlyCatalogSweep", () => {
  it("enqueues one per-connection sync job per active catalog_connection", async () => {
    const { db, queries } = fakeDb([
      { tenant_id: T1, connection_id: C1, platform: "woocommerce" },
      { tenant_id: T2, connection_id: C2, platform: "shopify" },
    ]);
    const sent: unknown[] = [];
    const result = await runNightlyCatalogSweep(async (payload) => {
      sent.push(payload);
      return "job-id";
    }, db);

    expect(result).toEqual({ connectionsFound: 2, enqueued: 2 });
    expect(sent).toEqual([
      { tenantId: T1, connectionId: C1, platform: "woocommerce", trigger: "nightly" },
      { tenantId: T2, connectionId: C2, platform: "shopify", trigger: "nightly" },
    ]);
    // Discovery reads ids + platform only, scoped to active connections — NO
    // credentials cross the tenant boundary (§3 exception stays minimal).
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("status = 'active'");
    expect(queries[0]).not.toMatch(/credentials/);
  });

  it("enqueues nothing when no connections are active", async () => {
    const { db } = fakeDb([]);
    let called = 0;
    const result = await runNightlyCatalogSweep(async () => {
      called++;
      return null;
    }, db);
    expect(result).toEqual({ connectionsFound: 0, enqueued: 0 });
    expect(called).toBe(0);
  });

  it("rejects a malformed discovery row (bad uuid / unknown platform)", async () => {
    const { db } = fakeDb([{ tenant_id: "nope", connection_id: C1, platform: "woocommerce" }]);
    await expect(runNightlyCatalogSweep(async () => null, db)).rejects.toThrow();
  });

  it("exposes the nightly cron", () => {
    expect(SYNC_NIGHTLY_CRON).toBe("30 2 * * *");
  });
});
