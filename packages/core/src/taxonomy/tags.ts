/**
 * v1.3 §1 product tag definitions (product_tag_defs) — a namespace SEPARATE
 * from the CRM `tags` table. No denorm on products (tags live only in the link
 * table), so delete is a plain cascade. Names are unique case-insensitively
 * per tenant; slugs are service-generated. matchOrCreateTagsTx is the shared
 * upsert used by CSV import (Task 15) and sync (Task 8).
 */
import { productTagDefs, withTenant, type TenantTx } from "@chaty/db";
import { z } from "zod";
import { CoreError, translateDbError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { slugifyCatalogName } from "./slug";

export type ProductTagRecord = typeof productTagDefs.$inferSelect;

export const productTagInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(255),
});

export type ProductTagInput = z.input<typeof productTagInputSchema>;

/** True when the error (or any wrapped cause) is a Postgres 23505 unique violation. */
function is23505(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 6 && cursor instanceof Error; depth++) {
    if ((cursor as Error & { code?: unknown }).code === "23505") return true;
    cursor = cursor.cause;
  }
  return false;
}

export async function createProductTag(tenantId: string, raw: unknown): Promise<ProductTagRecord> {
  const input = productTagInputSchema.parse(raw);
  return withTenant(tenantId, async (tx) => {
    try {
      const rows = await tx
        .insert(productTagDefs)
        .values({
          tenantId,
          name: input.name,
          slug: slugifyCatalogName(input.name, "tag"),
        })
        .returning();
      return rows[0]!;
    } catch (error) {
      translateDbError(error, "product tag");
    }
  });
}

export async function listProductTags(tenantId: string): Promise<ProductTagRecord[]> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators(tx);
    return tx
      .select()
      .from(productTagDefs)
      .where(eq(productTagDefs.tenantId, tenantId))
      .orderBy(productTagDefs.name);
  });
}

export async function deleteProductTag(
  tenantId: string,
  id: string,
): Promise<{ id: string } | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    const rows = await tx
      .delete(productTagDefs)
      .where(and(eq(productTagDefs.id, id), eq(productTagDefs.tenantId, tenantId)))
      .returning({ id: productTagDefs.id });
    return rows[0] ?? null;
  });
}

/**
 * Match-or-create each name (deduped case-insensitively, input order preserved)
 * on (tenant_id, lower(name)); returns tag ids in that deduped order. Runs
 * inside the caller's transaction. On a concurrent-creator 23505 each insert is
 * retried once as a re-select. `source` is accepted for call-site parity with
 * matchOrCreateBrandTx; product_tag_defs carries no source column.
 */
export async function matchOrCreateTagsTx(
  tx: TenantTx,
  tenantId: string,
  names: string[],
  source = "manual",
): Promise<string[]> {
  void source;
  const { sql } = drizzleOperators(tx);

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(name);
  }

  const ids: string[] = [];
  for (const name of deduped) {
    const selectExisting = async (): Promise<string | undefined> => {
      const res = await tx.execute(sql`
        select id::text as id from product_tag_defs
         where tenant_id = ${tenantId} and lower(name) = lower(${name})
         limit 1`);
      return (res.rows[0] as { id: string } | undefined)?.id;
    };

    const existing = await selectExisting();
    if (existing) {
      ids.push(existing);
      continue;
    }
    try {
      const rows = await tx
        .insert(productTagDefs)
        .values({ tenantId, name, slug: slugifyCatalogName(name, "tag") })
        .returning({ id: productTagDefs.id });
      ids.push(rows[0]!.id);
    } catch (error) {
      if (!is23505(error)) throw error;
      const raced = await selectExisting();
      if (!raced) {
        throw new CoreError("conflict", "product tag: concurrent create could not be resolved");
      }
      ids.push(raced);
    }
  }
  return ids;
}

/**
 * Non-tx wrapper over matchOrCreateTagsTx: opens its own withTenant. Used by
 * CSV import (Task 15), which upserts a row's tags outside a shared tx.
 */
export async function matchOrCreateTags(
  tenantId: string,
  names: string[],
  source = "manual",
): Promise<string[]> {
  return withTenant(tenantId, (tx) => matchOrCreateTagsTx(tx, tenantId, names, source));
}
