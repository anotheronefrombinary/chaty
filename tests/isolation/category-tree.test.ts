/**
 * v1.3 §8 concurrency: the advisory-lock serialization is only observable with
 * REAL parallel transactions, so these live in the isolation suite.
 *  1. Two concurrent reparents that would JOINTLY form a cycle → exactly one
 *     commits, the other rejects with code 'unprocessable' (422 at the route).
 *  2. Two concurrent reparents under a depth-5 chain cannot jointly exceed 6.
 *  3. The descendant CTE over a SYNTHETICALLY CYCLED tree (written via the
 *     admin pool — no service path can produce it) terminates and returns ≤ 6
 *     levels.
 */
import { afterAll, describe, expect, it } from "vitest";
import { closePools, withTenant } from "@chaty/db";
import {
  createCategory,
  expandCategoryDescendantsTx,
  resolveCategoryFilter,
  updateCategory,
} from "@chaty/core";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";

const T = TENANT_A.tenantId;

afterAll(async () => {
  await closePools();
  await closeHelperPools();
});

describe("category tree under concurrency", () => {
  it("two concurrent same-name ROOT creates both succeed with deterministic slug suffixing (§1 never-an-error)", async () => {
    // No parentId → the root path must STILL take claimCategoryTree, else both
    // compute slug 'sale' and one hits categories_slug_root_idx (23505).
    const results = await Promise.allSettled([
      createCategory(T, { name: "Sale" }),
      createCategory(T, { name: "Sale" }),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const slugs = (results as PromiseFulfilledResult<{ slug: string }>[])
      .map((r) => r.value.slug)
      .sort();
    expect(slugs).toEqual(["sale", "sale-2"]);
  });

  it("joint-cycle reparents: exactly one commits", async () => {
    const a = await createCategory(T, { name: "Race A" });
    const b = await createCategory(T, { name: "Race B" });
    const results = await Promise.allSettled([
      updateCategory(T, a.id, { parentId: b.id }),
      updateCategory(T, b.id, { parentId: a.id }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((bad[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "unprocessable",
    });
  });

  it("joint depth overflow: a depth-5 chain accepts at most one new leaf-parent move", async () => {
    let parent: string | null = null;
    const chain: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const c = await createCategory(T, { name: `Deep ${i}`, parentId: parent });
      chain.push(c.id);
      parent = c.id;
    }
    // Two 2-deep saplings racing to attach under the depth-5 leaf: each alone
    // would hit exactly 6+1 → both must reject; attaching a 1-deep node wins.
    const sapRoot = await createCategory(T, { name: "Sap root" });
    await createCategory(T, { name: "Sap child", parentId: sapRoot.id });
    const single = await createCategory(T, { name: "Single" });
    const results = await Promise.allSettled([
      updateCategory(T, sapRoot.id, { parentId: chain[4]! }), // depth 5 + 2 = 7 → reject
      updateCategory(T, single.id, { parentId: chain[4]! }), // depth 5 + 1 = 6 → ok
    ]);
    expect(results[0]!.status).toBe("rejected");
    expect(results[1]!.status).toBe("fulfilled");
  });

  it("descendant CTE over a synthetic cycle terminates (≤6 levels)", async () => {
    const x = await createCategory(T, { name: "Cyc X" });
    const y = await createCategory(T, { name: "Cyc Y", parentId: x.id });
    // Corrupt on purpose via the superuser pool (bypasses service + RESTRICT FK
    // is satisfied — both rows exist).
    await adminPool().query(`update categories set parent_id = $1 where id = $2`, [
      y.id,
      x.id,
    ]);
    const ids = await withTenant(T, (tx) => expandCategoryDescendantsTx(tx, T, [x.id]));
    expect(ids.size).toBeLessThanOrEqual(6 + 1);
    // And the shared filter helper survives it too.
    const resolved = await resolveCategoryFilter(T, "Cyc X");
    expect(resolved.length).toBeGreaterThanOrEqual(1);
    // Repair so later suites see a sane tree.
    await adminPool().query(`update categories set parent_id = null where id = $1`, [x.id]);
  });
});
