/**
 * Nightly catalog-translate fan-out + payload-validation tests (SPEC §5).
 * DB-free: the cross-tenant discovery read and the per-tenant reconcile seam are
 * both injected, so this pins the sweep contract without touching the ops role.
 */
import { describe, expect, it } from "vitest";
import {
  CATALOG_TRANSLATE_CRON,
  runNightlyTranslateSweep,
  type SweepDb,
} from "./catalog-translate.js";
import { catalogTranslatePayloadSchema } from "./types.js";

const T1 = "78be47ff-cf03-4851-a797-61b75b178484";
const T2 = "11111111-2222-4333-8444-555555555555";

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

describe("runNightlyTranslateSweep", () => {
  it("reconciles each tenant with configured locales via the injected seam", async () => {
    const { db, queries } = fakeDb([{ tenant_id: T1 }, { tenant_id: T2 }]);
    const swept: string[] = [];
    const result = await runNightlyTranslateSweep(db, async (id) => {
      swept.push(id);
      return { translated: 3, capped: id === T2 };
    });

    expect(result).toEqual({ tenants: 2, translated: 6, capped: 1 });
    expect(swept).toEqual([T1, T2]);
    // Discovery reads tenant ids only, gated on a non-empty locales array — NO
    // credentials cross the tenant boundary (§3 exception stays minimal).
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("locales");
    expect(queries[0]).not.toMatch(/litellm|credentials|secret/);
  });

  it("does nothing when no tenant has configured locales", async () => {
    const { db } = fakeDb([]);
    let called = 0;
    const result = await runNightlyTranslateSweep(db, async () => {
      called++;
      return { translated: 0, capped: false };
    });
    expect(result).toEqual({ tenants: 0, translated: 0, capped: 0 });
    expect(called).toBe(0);
  });

  it("rejects a malformed discovery row (bad uuid)", async () => {
    const { db } = fakeDb([{ tenant_id: "nope" }]);
    await expect(
      runNightlyTranslateSweep(db, async () => ({ translated: 0, capped: false })),
    ).rejects.toThrow();
  });

  it("exposes the nightly cron", () => {
    expect(CATALOG_TRANSLATE_CRON).toBe("15 4 * * *");
  });
});

describe("catalogTranslatePayloadSchema", () => {
  it("accepts the entity shape", () => {
    const parsed = catalogTranslatePayloadSchema.parse({
      tenantId: T1,
      entityType: "product",
      entityId: T2,
    });
    expect(parsed).toMatchObject({ entityType: "product" });
  });

  it("accepts the nightly-sweep marker", () => {
    expect(catalogTranslatePayloadSchema.parse({ trigger: "nightly-sweep" })).toEqual({
      trigger: "nightly-sweep",
    });
  });

  it("rejects an unknown entityType and a bad uuid", () => {
    expect(
      catalogTranslatePayloadSchema.safeParse({ tenantId: T1, entityType: "widget", entityId: T2 })
        .success,
    ).toBe(false);
    expect(
      catalogTranslatePayloadSchema.safeParse({ tenantId: "x", entityType: "product", entityId: T2 })
        .success,
    ).toBe(false);
  });
});
