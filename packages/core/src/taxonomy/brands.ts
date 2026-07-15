/**
 * v1.3 §1 brands. deleteBrand is the ONLY sanctioned delete path (sync NEVER
 * sweeps brands — §3 no-sweep contract): in ONE withTenant transaction it
 * (a) NULLs products.brand_id (the FK is SET NULL, but we do it explicitly so
 * the count is returned and the denorm rewrite sees the same set), (b) clears
 * the products.brand denorm text (tsvector follows), (c) strips the brand id
 * from promotions.applies_to — an emptied promo flips active=false — then
 * deletes the row. Rename rewrites products.brand for every product holding
 * this brand_id in the same transaction (§1 maintenance events).
 */
import { brands, withTenant, type TenantTx } from "@chaty/db";
import { z } from "zod";
import { CoreError, translateDbError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { enqueueTranslateBestEffort } from "../translations";
import { stripIdFromPromotionsTx } from "./promotions-strip";
import { slugifyCatalogName } from "./slug";

export type BrandRecord = typeof brands.$inferSelect;

export const brandInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(255),
  logoUrl: z.url().max(2000).nullable().optional(),
  description: z.string().trim().max(10_000).nullable().optional(),
});

export const brandPatchSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(255).optional(),
    logoUrl: z.url().max(2000).nullable().optional(),
    description: z.string().trim().max(10_000).nullable().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { error: "empty patch" });

export type BrandInput = z.input<typeof brandInputSchema>;
export type BrandPatchInput = z.input<typeof brandPatchSchema>;

/** True when the error (or any wrapped cause) is a Postgres 23505 unique violation. */
function is23505(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 6 && cursor instanceof Error; depth++) {
    if ((cursor as Error & { code?: unknown }).code === "23505") return true;
    cursor = cursor.cause;
  }
  return false;
}

async function loadBrandTx(
  tx: TenantTx,
  tenantId: string,
  id: string,
): Promise<BrandRecord | null> {
  const { and, eq } = drizzleOperators(tx);
  const rows = await tx
    .select()
    .from(brands)
    .where(and(eq(brands.id, id), eq(brands.tenantId, tenantId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function createBrand(tenantId: string, raw: unknown): Promise<BrandRecord> {
  const input = brandInputSchema.parse(raw);
  const created = await withTenant(tenantId, async (tx) => {
    try {
      const rows = await tx
        .insert(brands)
        .values({
          tenantId,
          name: input.name,
          slug: slugifyCatalogName(input.name, "brand"),
          logoUrl: input.logoUrl ?? null,
          description: input.description ?? null,
        })
        .returning();
      return rows[0]!;
    } catch (error) {
      translateDbError(error, "brand");
    }
  });
  // §5: refresh machine translations for the new brand (best-effort, no-op when off).
  await enqueueTranslateBestEffort(tenantId, "brand", created.id);
  return created;
}

export async function updateBrand(
  tenantId: string,
  id: string,
  raw: unknown,
): Promise<BrandRecord | null> {
  const patch = brandPatchSchema.parse(raw);
  const result = await withTenant(tenantId, async (tx) => {
    const existing = await loadBrandTx(tx, tenantId, id);
    if (!existing) return null;

    const renaming = patch.name !== undefined && patch.name !== existing.name;
    const newName = patch.name ?? existing.name;
    const { and, eq, sql } = drizzleOperators(tx);

    const setValues: Partial<typeof brands.$inferInsert> = { updatedAt: new Date() };
    if (patch.name !== undefined) setValues.name = patch.name;
    if (Object.prototype.hasOwnProperty.call(patch, "logoUrl")) {
      setValues.logoUrl = patch.logoUrl ?? null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "description")) {
      setValues.description = patch.description ?? null;
    }
    if (renaming) setValues.slug = slugifyCatalogName(newName, "brand");

    let rows: BrandRecord[];
    try {
      rows = await tx
        .update(brands)
        .set(setValues)
        .where(and(eq(brands.id, id), eq(brands.tenantId, tenantId)))
        .returning();
    } catch (error) {
      translateDbError(error, "brand");
    }
    const updated = rows[0]!;

    // Rename rewrites the products.brand denorm for every product holding this brand_id.
    if (renaming) {
      await tx.execute(sql`
        update products
           set brand = ${newName}, updated_at = now()
         where brand_id = ${id} and tenant_id = ${tenantId}`);
    }
    return updated;
  });
  // §5: name/description may have changed — refresh machine translations.
  if (result !== null) await enqueueTranslateBestEffort(tenantId, "brand", result.id);
  return result;
}

export async function deleteBrand(
  tenantId: string,
  id: string,
): Promise<{ productsCleared: number; promotionsDeactivated: number } | null> {
  return withTenant(tenantId, async (tx) => {
    const existing = await loadBrandTx(tx, tenantId, id);
    if (!existing) return null;
    const { sql } = drizzleOperators(tx);

    // (a+b) NULL brand_id and clear the brand denorm for every product holding
    // this brand; the count returned is the set that changed.
    const cleared = await tx.execute(sql`
      update products
         set brand_id = null, brand = null, updated_at = now()
       where brand_id = ${id} and tenant_id = ${tenantId}
     returning id`);
    const productsCleared = cleared.rows.length;

    // (c) strip the id from promotions (scope=brands); emptied ⇒ deactivated.
    const promotionsDeactivated = await stripIdFromPromotionsTx(tx, tenantId, "brands", id);

    // delete the brand row.
    await tx.execute(sql`delete from brands where id = ${id} and tenant_id = ${tenantId}`);

    return { productsCleared, promotionsDeactivated };
  });
}

export async function listBrands(
  tenantId: string,
): Promise<Array<BrandRecord & { productCount: number }>> {
  return withTenant(tenantId, async (tx) => {
    const { eq, sql } = drizzleOperators(tx);
    const rows = await tx
      .select({
        brand: brands,
        productCount: sql<number>`coalesce((
          select count(*) from products p
           where p.tenant_id = ${brands.tenantId} and p.brand_id = ${brands.id}
        ), 0)::int`,
      })
      .from(brands)
      .where(eq(brands.tenantId, tenantId))
      .orderBy(brands.name);
    return rows.map((r) => ({ ...r.brand, productCount: Number(r.productCount) }));
  });
}

/**
 * Match on (tenant_id, lower(name)); create when absent. Used by CSV import
 * (Task 15) and sync (Task 8). On a concurrent-creator 23505 the insert is
 * retried once as a re-select. Runs inside the caller's transaction.
 */
export async function matchOrCreateBrandTx(
  tx: TenantTx,
  tenantId: string,
  name: string,
  source = "manual",
): Promise<string> {
  const { sql } = drizzleOperators(tx);
  const selectExisting = async (): Promise<string | undefined> => {
    const res = await tx.execute(sql`
      select id::text as id from brands
       where tenant_id = ${tenantId} and lower(name) = lower(${name})
       limit 1`);
    return (res.rows[0] as { id: string } | undefined)?.id;
  };

  const existing = await selectExisting();
  if (existing) return existing;

  try {
    const rows = await tx
      .insert(brands)
      .values({
        tenantId,
        name,
        slug: slugifyCatalogName(name, "brand"),
        source,
      })
      .returning({ id: brands.id });
    return rows[0]!.id;
  } catch (error) {
    if (!is23505(error)) throw error;
    const raced = await selectExisting();
    if (raced) return raced;
    throw new CoreError("conflict", "brand: concurrent create could not be resolved");
  }
}

/**
 * Non-tx wrapper over matchOrCreateBrandTx: opens its own withTenant. Used by
 * CSV import (Task 15), which upserts a brand per row outside a shared tx.
 */
export async function matchOrCreateBrand(
  tenantId: string,
  name: string,
  source = "manual",
): Promise<string> {
  return withTenant(tenantId, (tx) => matchOrCreateBrandTx(tx, tenantId, name, source));
}
