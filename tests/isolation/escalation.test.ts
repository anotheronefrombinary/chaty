/**
 * Escalation probes — the GUC mechanism itself.
 *
 * 1. set_config injection: a tenantId like "' , true); select 1; --" must
 *    never escape. Two layers:
 *      a. withTenant's zod boundary rejects any non-UUID before SQL is built.
 *      b. Even if a future code path skipped that check, set_config is
 *         parameterized — the payload lands byte-for-byte as the GUC *value*
 *         (data, not SQL), and every policy evaluation then fails the ::uuid
 *         cast (22P02) — fail-closed, no rows.
 *
 * 2. withTenant nesting — decided semantics, asserted here:
 *      Calling withTenant(B) inside withTenant(A)'s callback is SAFE and
 *      means "an independent unit of work for B": it opens its own
 *      transaction on another pooled connection, so the two GUCs never
 *      interact. SET LOCAL is per-transaction; there is no cross-connection
 *      bleed, and the outer transaction keeps GUC A throughout.
 *
 *      Raw SET LOCAL inside a *savepoint* (drizzle nested tx.transaction)
 *      follows Postgres scoping: rolled back with the savepoint on failure,
 *      but PERSISTING into the outer transaction when the savepoint commits.
 *      That last behavior is pinned below as the documented footgun — it is
 *      exactly why application code must never call set_config directly and
 *      must open a fresh withTenant instead.
 */
import { afterAll, describe, expect, it } from "vitest";
import {
  appPool,
  closeHelperPools,
  errorChainText,
  pgErrorCode,
  withGuc,
} from "./helpers.js";
import { TENANT_A, TENANT_B } from "./fixtures.js";
import { closePools, products, withTenant } from "@chaty/db";

const INJECTION_PAYLOAD = "' , true); select 1; --";

afterAll(async () => {
  await closePools();
  await closeHelperPools();
});

describe("environment sanity", () => {
  it("withTenant runs against chaty_test as the chaty_app role", async () => {
    const result = await withTenant(TENANT_A.tenantId, (tx) =>
      tx.execute("select current_database() as db, current_user as usr"),
    );
    const row = result.rows[0] as { db: string; usr: string };
    expect(row.db).toBe("chaty_test");
    expect(row.usr).toBe("chaty_app");
  });
});

describe("set_config injection", () => {
  it("withTenant rejects a non-UUID tenantId at the zod boundary", async () => {
    await expect(
      withTenant(INJECTION_PAYLOAD, async () => "should never run"),
    ).rejects.toThrow(/must be a UUID/);
  });

  it("parameterized set_config treats the payload as data — it cannot escape", async () => {
    await withGuc(appPool(), INJECTION_PAYLOAD, async (client) => {
      // The whole payload is the GUC *value*, byte-for-byte: nothing was
      // spliced into SQL, the trailing "select 1; --" never executed as a
      // statement.
      const res = await client.query(
        "select current_setting('app.tenant_id', true) as guc",
      );
      expect(res.rows[0]?.guc).toBe(INJECTION_PAYLOAD);
    });
  });

  it("a poisoned GUC fails closed: policy evaluation errors, no rows come back", async () => {
    let caught: unknown;
    try {
      await withGuc(appPool(), INJECTION_PAYLOAD, async (client) => {
        await client.query("select id from products");
      });
    } catch (err) {
      caught = err;
    }
    expect(caught, "select under a non-UUID GUC must raise").toBeDefined();
    // 22P02: invalid input syntax for type uuid — the policy's ::uuid cast.
    expect(pgErrorCode(caught), errorChainText(caught)).toBe("22P02");
  });
});

describe("withTenant nesting", () => {
  it("inner withTenant(B) is an independent transaction; outer keeps GUC A", async () => {
    await withTenant(TENANT_A.tenantId, async (outerTx) => {
      const before = await outerTx.select().from(products);
      expect(before.length).toBeGreaterThan(0);
      expect(before.every((p) => p.tenantId === TENANT_A.tenantId)).toBe(true);

      // Sanctioned nesting: a fresh unit of work for B on its own connection.
      const innerRows = await withTenant(TENANT_B.tenantId, (innerTx) =>
        innerTx.select().from(products),
      );
      expect(innerRows.length).toBeGreaterThan(0);
      expect(innerRows.every((p) => p.tenantId === TENANT_B.tenantId)).toBe(true);

      // The outer transaction is untouched: same GUC, same visibility.
      const guc = await outerTx.execute(
        "select current_setting('app.tenant_id', true) as guc",
      );
      expect((guc.rows[0] as { guc: string }).guc).toBe(TENANT_A.tenantId);
      const after = await outerTx.select().from(products);
      expect(after.every((p) => p.tenantId === TENANT_A.tenantId)).toBe(true);
      expect(after.length).toBe(before.length);
    });
  });

  it("a rolled-back savepoint reverts a raw GUC change (SET LOCAL scoping)", async () => {
    await withTenant(TENANT_A.tenantId, async (outerTx) => {
      let thrown: unknown;
      try {
        await outerTx.transaction(async (sp) => {
          // Simulates buggy code flipping the GUC inside a savepoint…
          await sp.execute(
            `select set_config('app.tenant_id', '${TENANT_B.tenantId}', true)`,
          );
          throw new Error("boom — force savepoint rollback");
        });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();

      // …the rollback restored GUC A along with everything else.
      const guc = await outerTx.execute(
        "select current_setting('app.tenant_id', true) as guc",
      );
      expect((guc.rows[0] as { guc: string }).guc).toBe(TENANT_A.tenantId);
      const rows = await outerTx.select().from(products);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((p) => p.tenantId === TENANT_A.tenantId)).toBe(true);
    });
  });

  it("PINNED FOOTGUN: a committed savepoint's raw set_config persists into the outer tx", async () => {
    // This is standard Postgres SET LOCAL scoping, pinned on purpose: a raw
    // set_config that survives its savepoint re-tenants the REST of the outer
    // transaction. This is why set_config('app.tenant_id', …) is forbidden
    // everywhere except inside withTenant itself — sanctioned nesting is a
    // fresh withTenant call (previous test). If this test ever fails because
    // @chaty/db added a guard (e.g. re-asserting the GUC after nested
    // transactions), that is an improvement: update this pin.
    await withTenant(TENANT_A.tenantId, async (outerTx) => {
      await outerTx.transaction(async (sp) => {
        await sp.execute(
          `select set_config('app.tenant_id', '${TENANT_B.tenantId}', true)`,
        );
      });
      const guc = await outerTx.execute(
        "select current_setting('app.tenant_id', true) as guc",
      );
      expect((guc.rows[0] as { guc: string }).guc).toBe(TENANT_B.tenantId);
      const rows = await outerTx.select().from(products);
      expect(rows.every((p) => p.tenantId === TENANT_B.tenantId)).toBe(true);
    });
  });
});
