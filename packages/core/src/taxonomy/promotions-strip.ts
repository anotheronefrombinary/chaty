/**
 * v1.3 §1 shared taxonomy-delete maintenance: strip a taxonomy id from every
 * promotions.applies_to id-list for a given scope. A promotion whose id-list
 * empties as a result flips active=false. Returns the count deactivated.
 *
 * Used by deleteCategory (scope="categories") and deleteBrand (scope="brands")
 * so the "emptied promo ⇒ deactivated" rule stays identical across taxonomies.
 */
import type { TenantTx } from "@chaty/db";
import { drizzleOperators } from "../products/operators";

export async function stripIdFromPromotionsTx(
  tx: TenantTx,
  tenantId: string,
  scope: "categories" | "brands",
  id: string,
): Promise<number> {
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    with hit as (
      select id,
             (applies_to - 'ids') ||
               jsonb_build_object('ids',
                 coalesce((select jsonb_agg(x) from jsonb_array_elements_text(applies_to->'ids') x
                            where x <> ${id}), '[]'::jsonb)) as next
        from promotions
       where tenant_id = ${tenantId}
         and applies_to->>'scope' = ${scope}
         and applies_to->'ids' ? ${id}
    )
    update promotions p
       set applies_to = hit.next,
           active = case when hit.next->'ids' = '[]'::jsonb then false else p.active end,
           updated_at = now()
      from hit
     where p.id = hit.id
       and p.tenant_id = ${tenantId}
   returning (hit.next->'ids' = '[]'::jsonb) as emptied
  `);
  return (res.rows as Array<{ emptied: boolean }>).filter((r) => r.emptied).length;
}
