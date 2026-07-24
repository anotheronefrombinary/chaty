/**
 * listCategories — catalog BROWSE surface (agent `list_categories` tool, §4).
 *
 * Groups this tenant's LIVE, priced catalog by `products.category` so the agent
 * can answer "what do you sell?" and orient before a keyword search. Only
 * categories with ≥1 ACTIVE product carrying a non-null denormalized price_min
 * are returned (draft/archived/priceless rows never surface); productCount is
 * the count of those rows and priceFrom the min(price_min) as a numeric string.
 *
 * Isolation: the one statement runs inside withTenant (RLS-bound app role) and
 * keeps a hand-written tenant_id predicate as belt-and-suspenders (iron rule 4).
 */
import { products, withTenant } from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "./operators";

export interface CategoryOverview {
  category: string;
  productCount: number;
  priceFrom: string | null;
}

/**
 * Row contract for the aggregate below. node-postgres returns `count(*)::int`
 * as a JS number and NUMERIC (min(price_min)::text) as a string; z.coerce keeps
 * the parse robust either way.
 */
const rowSchema = z.object({
  category: z.string(),
  product_count: z.coerce.number().int(),
  price_from: z.string().nullable(),
});

export async function listCategories(tenantId: string): Promise<CategoryOverview[]> {
  const result = await withTenant(tenantId, (tx) => {
    const { sql } = drizzleOperators(tx);
    return tx.execute(sql`
      select ${products.category} as category,
             count(*)::int as product_count,
             min(${products.priceMin})::text as price_from
      from ${products}
      where ${products.tenantId} = ${tenantId}
        and ${products.active}
        and ${products.category} is not null
        and ${products.priceMin} is not null
      group by ${products.category}
      order by lower(${products.category}) asc
    `);
  });
  return z
    .array(rowSchema)
    .parse(result.rows)
    .map((r) => ({
      category: r.category,
      productCount: r.product_count,
      priceFrom: r.price_from,
    }));
}
