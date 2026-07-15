/**
 * v1.3 §8 "backfill idempotency rerun": the full backfill executes TWICE against
 * seeded data with byte-identical end state, including
 *   - the root-category ON CONFLICT (parent-NULL partial index) path,
 *   - the slug-collision suffix policy ('BFShoes' vs 'bfshoes ' → bfshoes /
 *     bfshoes-2, ordered by source string, BOTH source strings still mapping
 *     their products; category names are FILE-UNIQUE so the by-name join in
 *     backfill statement 2 can never match another suite's roots — §8),
 *   - the status/active mapping (active=false → archived).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools, REPO_ROOT } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";

const DRIZZLE_DIR = path.join(REPO_ROOT, "packages/db/drizzle");
const MARKER = "-- v1.3 catalog-parity backfill";

function backfillStatements(): string[] {
  const file = readdirSync(DRIZZLE_DIR).find(
    (f) => f.endsWith(".sql") && readFileSync(path.join(DRIZZLE_DIR, f), "utf8").startsWith(MARKER),
  );
  if (!file) throw new Error("catalog-parity backfill migration not found");
  return readFileSync(path.join(DRIZZLE_DIR, file), "utf8")
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

async function runBackfill(): Promise<void> {
  for (const stmt of backfillStatements()) {
    await adminPool().query(stmt);
  }
}

/** Full deterministic snapshot of the backfill-owned state for tenant A. */
async function snapshot(): Promise<string> {
  const cats = await adminPool().query(
    `select name, slug, parent_id, source from categories
      where tenant_id = $1 order by slug`,
    [TENANT_A.tenantId],
  );
  const links = await adminPool().query(
    `select pc.product_id, c.slug, pc.is_primary
       from product_categories pc join categories c on c.id = pc.category_id
      where pc.tenant_id = $1 order by pc.product_id, c.slug`,
    [TENANT_A.tenantId],
  );
  const brands = await adminPool().query(
    `select name, slug from brands where tenant_id = $1 order by slug`,
    [TENANT_A.tenantId],
  );
  const imgs = await adminPool().query(
    `select product_id, variant_id, url, position from product_images
      where tenant_id = $1 order by product_id, variant_id nulls first, url`,
    [TENANT_A.tenantId],
  );
  const prods = await adminPool().query(
    `select id, status, active, brand_id from products
      where tenant_id = $1 order by id`,
    [TENANT_A.tenantId],
  );
  return JSON.stringify({ c: cats.rows, l: links.rows, b: brands.rows, i: imgs.rows, p: prods.rows });
}

let productShoes = "";
let productShoesTrailing = "";

beforeAll(async () => {
  // Hermetic: clear any prior partial run's FILE-UNIQUE roots so backfill
  // statement 2's by-name join can only match THIS file's products (§8).
  await adminPool().query(
    `delete from categories where tenant_id = $1 and parent_id is null and name in ('BFShoes', 'bfshoes ')`,
    [TENANT_A.tenantId],
  );
  // Seed pre-v1.3-shaped products: string category/brand, image_url, active flags.
  const insert = async (name: string, category: string, active: boolean): Promise<string> => {
    const res = await adminPool().query<{ id: string }>(
      `insert into products (tenant_id, name, category, brand, image_url, active, currency)
       values ($1, $2, $3, 'AcmeBrand', 'https://example.com/bf.jpg', $4, $5)
       returning id`,
      [TENANT_A.tenantId, name, category, active, TENANT_A.currency],
    );
    return res.rows[0]!.id;
  };
  productShoes = await insert("Backfill Shoes", "BFShoes", true);
  productShoesTrailing = await insert("Backfill shoes-trailing", "bfshoes ", true);
  await insert("Backfill archived", "BFShoes", false);
});

afterAll(async () => {
  await closeHelperPools();
});

describe("catalog-parity backfill", () => {
  it("run 1 creates rows; run 2 is byte-identical (idempotent end-to-end)", async () => {
    await runBackfill();
    const first = await snapshot();
    await runBackfill();
    const second = await snapshot();
    expect(second).toBe(first);
  });

  it("slug collision policy: 'BFShoes' → bfshoes, 'bfshoes ' → bfshoes-2; both keep their products", async () => {
    const cats = await adminPool().query<{ id: string; name: string; slug: string }>(
      `select id, name, slug from categories
        where tenant_id = $1 and slug in ('bfshoes', 'bfshoes-2') order by slug`,
      [TENANT_A.tenantId],
    );
    expect(cats.rows.map((r) => r.slug)).toEqual(["bfshoes", "bfshoes-2"]);
    // 'BFShoes' sorts before 'bfshoes ' (ORDER BY name) → keeps the bare slug.
    expect(cats.rows[0]!.name).toBe("BFShoes");
    expect(cats.rows[1]!.name).toBe("bfshoes ");

    const linkOf = async (productId: string): Promise<string[]> => {
      const r = await adminPool().query<{ slug: string }>(
        `select c.slug from product_categories pc
           join categories c on c.id = pc.category_id
          where pc.product_id = $1`,
        [productId],
      );
      return r.rows.map((x) => x.slug);
    };
    expect(await linkOf(productShoes)).toContain("bfshoes");
    expect(await linkOf(productShoesTrailing)).toContain("bfshoes-2");
  });

  it("status/active mapping: active=false → archived, active=true stays active; brand + images landed", async () => {
    const res = await adminPool().query<{ status: string; active: boolean; brand_id: string | null }>(
      `select status, active, brand_id from products
        where tenant_id = $1 and name like 'Backfill%' order by name`,
      [TENANT_A.tenantId],
    );
    for (const row of res.rows) {
      expect(row.status).toBe(row.active ? "active" : "archived");
      expect(row.brand_id).not.toBeNull();
    }
    const img = await adminPool().query(
      `select 1 from product_images where product_id = $1 and variant_id is null and position = 0`,
      [productShoes],
    );
    expect(img.rowCount).toBe(1);
  });
});
