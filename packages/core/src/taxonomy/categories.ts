/**
 * v1.3 §1 categories — the ONLY sanctioned mutation paths for the tree.
 *
 * Invariants owned here:
 *  - depth ≤ 6 and acyclicity, enforced under claimCategoryTree (per-tenant
 *    pg_advisory_xact_lock) with a POST-lock ancestor re-read;
 *  - slug generation + deterministic -2/-3 sibling suffixing (never an error);
 *  - deleteCategory: reparent children → delete row (links cascade) → re-elect
 *    deterministic primaries → refresh products.category denorm → strip the id
 *    from promotions.applies_to (emptied promo ⇒ active=false);
 *  - every recursive traversal is cycle-proof regardless of data state (the
 *    CTE carries depth < 6), so corrupted data yields a truncated result,
 *    never a runaway query.
 */
import { categories, claimCategoryTree, withTenant, type TenantTx } from "@chaty/db";
import { z } from "zod";
import { CoreError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { enqueueTranslateBestEffort } from "../translations";
import { stripIdFromPromotionsTx } from "./promotions-strip";
import { categoryCreateSchema, categoryPatchSchema } from "./schemas";
import { slugifyCatalogName } from "./slug";

export { slugifyCatalogName } from "./slug";

export const MAX_CATEGORY_DEPTH = 6;
export type CategoryRecord = typeof categories.$inferSelect;
export interface CategoryTreeNode extends CategoryRecord {
  productCount: number;
  children: CategoryTreeNode[];
}

// ---------------------------------------------------------------------------
// Small internal utilities
// ---------------------------------------------------------------------------

/** True when the error (or any wrapped cause) is a Postgres 23505 unique violation. */
function is23505(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 6 && cursor instanceof Error; depth++) {
    if ((cursor as Error & { code?: unknown }).code === "23505") return true;
    cursor = cursor.cause;
  }
  return false;
}

/**
 * Run `fn` inside a SAVEPOINT; on a 23505 unique-violation, roll the savepoint
 * back and retry ONCE (the outer transaction stays usable). Used for the
 * slug-suffix belt and the deterministic primary re-election — both hold the
 * per-tenant advisory lock in practice, so the retry is a belt, never the
 * hot path. Spec §1: sibling-slug suffixing is "never an error".
 */
async function retryOnce23505<T>(tx: TenantTx, fn: (t: TenantTx) => Promise<T>): Promise<T> {
  try {
    return await tx.transaction((sp) => fn(sp as unknown as TenantTx));
  } catch (error) {
    if (!is23505(error)) throw error;
  }
  return await tx.transaction((sp) => fn(sp as unknown as TenantTx));
}

async function loadCategoryTx(
  tx: TenantTx,
  tenantId: string,
  id: string,
): Promise<CategoryRecord | null> {
  const { and, eq } = drizzleOperators(tx);
  const rows = await tx
    .select()
    .from(categories)
    .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Free sibling slug in the scope `parentId` (NULL = root). Returns `baseSlug`
 * when unused, else `baseSlug-N` with the smallest free N ≥ 2. Parameterized
 * throughout — user text never interpolated. `parent_id IS NOT DISTINCT FROM`
 * makes NULL (root) compare equal, matching the partial unique indexes.
 */
export async function ensureUniqueSiblingSlugTx(
  tx: TenantTx,
  tenantId: string,
  parentId: string | null,
  baseSlug: string,
  excludeId?: string,
): Promise<string> {
  const { sql } = drizzleOperators(tx);
  const pattern = `^${baseSlug}-[0-9]+$`;
  const res = await tx.execute(sql`
    select slug from categories
     where tenant_id = ${tenantId}
       and parent_id is not distinct from ${parentId}
       and (slug = ${baseSlug} or slug ~ ${pattern})
       ${excludeId ? sql`and id <> ${excludeId}` : sql``}
  `);
  const taken = new Set((res.rows as Array<{ slug: string }>).map((r) => r.slug));
  if (!taken.has(baseSlug)) return baseSlug;
  let n = 2;
  while (taken.has(`${baseSlug}-${n}`)) n++;
  return `${baseSlug}-${n}`;
}

/**
 * Ancestor chain of `id` walking parent_id UP: {ids, depth}. depth is 1-based
 * (a root is depth 1). Cycle-proof: the recursive term carries a path array
 * (`NOT c.id = ANY(path)`) and a `depth < 6` cap, so corrupted data yields a
 * truncated chain, never a runaway.
 */
async function ancestorChainTx(
  tx: TenantTx,
  tenantId: string,
  id: string,
): Promise<{ ids: string[]; depth: number }> {
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    with recursive chain as (
      select id, parent_id, 1 as depth, array[id] as path
        from categories
       where tenant_id = ${tenantId} and id = ${id}
      union all
      select c.id, c.parent_id, ch.depth + 1, ch.path || c.id
        from categories c
        join chain ch on c.id = ch.parent_id
       where c.tenant_id = ${tenantId}
         and ch.depth < ${MAX_CATEGORY_DEPTH}
         and not (c.id = any(ch.path))
    )
    select id::text as id, depth from chain
  `);
  const rows = res.rows as Array<{ id: string; depth: number }>;
  return {
    ids: rows.map((r) => r.id),
    depth: rows.reduce((m, r) => Math.max(m, Number(r.depth)), 0),
  };
}

/** Max depth (≥1) of the subtree rooted at `id`, cycle-proof (depth < 6 + path guard). */
async function subtreeDepthTx(tx: TenantTx, tenantId: string, id: string): Promise<number> {
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    with recursive sub as (
      select id, 1 as depth, array[id] as path
        from categories
       where tenant_id = ${tenantId} and id = ${id}
      union all
      select c.id, s.depth + 1, s.path || c.id
        from categories c
        join sub s on c.parent_id = s.id
       where c.tenant_id = ${tenantId}
         and s.depth < ${MAX_CATEGORY_DEPTH}
         and not (c.id = any(s.path))
    )
    select coalesce(max(depth), 1) as depth from sub
  `);
  return Number((res.rows[0] as { depth: number }).depth);
}

/**
 * Post-lock tree-integrity gate. Rejects cycles (newParent is `categoryId`
 * itself or a descendant of it) and depth-cap breaches. `categoryId` is null
 * for create (the new node is a leaf ⇒ subtree depth 1). newParentId null =
 * move to root: no cycle possible, depth only shrinks — nothing to check.
 */
async function assertTreeInvariantTx(
  tx: TenantTx,
  tenantId: string,
  categoryId: string | null,
  newParentId: string | null,
): Promise<void> {
  if (newParentId === null) return;
  const chain = await ancestorChainTx(tx, tenantId, newParentId);
  if (chain.ids.length === 0) {
    throw new CoreError("not_found", `category tree: parent ${newParentId} not found`);
  }
  if (newParentId === categoryId || (categoryId !== null && chain.ids.includes(categoryId))) {
    throw new CoreError("unprocessable", "category tree: cycle");
  }
  const subtreeDepth = categoryId === null ? 1 : await subtreeDepthTx(tx, tenantId, categoryId);
  if (chain.depth + subtreeDepth > MAX_CATEGORY_DEPTH) {
    throw new CoreError("unprocessable", "category tree: depth cap 6 exceeded");
  }
}

/**
 * Strip `categoryId` from every promotions.applies_to (scope=categories) list;
 * a promotion whose id-list empties is deactivated. Returns the count emptied.
 * Thin wrapper over the shared `stripIdFromPromotionsTx` (also used by brands).
 */
async function stripCategoryFromPromotionsTx(
  tx: TenantTx,
  tenantId: string,
  categoryId: string,
): Promise<number> {
  return stripIdFromPromotionsTx(tx, tenantId, "categories", categoryId);
}

/**
 * Re-elect deterministic primary links for `productIds` (survivor = lowest
 * category position, tie-break category name) when a product has links but no
 * primary, then rewrite products.category to the primary's name (or NULL).
 * Reused by Task 6 nested writes and deleteCategory. NO-OP on empty input.
 */
export async function refreshPrimaryCategoryDenormTx(
  tx: TenantTx,
  tenantId: string,
  productIds: readonly string[],
): Promise<void> {
  if (productIds.length === 0) return;
  const { sql } = drizzleOperators(tx);
  for (const pid of productIds) {
    const hasPrimary = await tx.execute(sql`
      select 1 from product_categories
       where tenant_id = ${tenantId} and product_id = ${pid} and is_primary
       limit 1`);
    if (hasPrimary.rows.length === 0) {
      const survivor = await tx.execute(sql`
        select pc.category_id::text as category_id
          from product_categories pc
          join categories c on c.id = pc.category_id and c.tenant_id = ${tenantId}
         where pc.tenant_id = ${tenantId} and pc.product_id = ${pid}
         order by c.position asc, c.name asc
         limit 1`);
      const row = survivor.rows[0] as { category_id: string } | undefined;
      if (row) {
        await retryOnce23505(tx, (t) =>
          t.execute(sql`
            update product_categories set is_primary = true
             where tenant_id = ${tenantId}
               and product_id = ${pid}
               and category_id = ${row.category_id}`),
        );
      }
    }
    await tx.execute(sql`
      update products p
         set category = (
               select c.name
                 from product_categories pc
                 join categories c on c.id = pc.category_id and c.tenant_id = ${tenantId}
                where pc.tenant_id = ${tenantId} and pc.product_id = ${pid} and pc.is_primary
                limit 1),
             updated_at = now()
       where p.id = ${pid} and p.tenant_id = ${tenantId}`);
  }
}

/** All ids reachable DOWN from `ids` (inclusive), cycle-proof (depth < 6 + path guard). */
export async function expandCategoryDescendantsTx(
  tx: TenantTx,
  tenantId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const result = new Set<string>(ids);
  if (ids.length === 0) return result;
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    with recursive sub as (
      select id, 1 as depth, array[id] as path
        from categories
       where tenant_id = ${tenantId} and id in ${ids}
      union all
      select c.id, s.depth + 1, s.path || c.id
        from categories c
        join sub s on c.parent_id = s.id
       where c.tenant_id = ${tenantId}
         and s.depth < ${MAX_CATEGORY_DEPTH}
         and not (c.id = any(s.path))
    )
    select distinct id::text as id from sub
  `);
  for (const r of res.rows as Array<{ id: string }>) result.add(r.id);
  return result;
}

// ---------------------------------------------------------------------------
// Public service API
// ---------------------------------------------------------------------------

export async function createCategory(tenantId: string, raw: unknown): Promise<CategoryRecord> {
  const input = categoryCreateSchema.parse(raw);
  const parentId = input.parentId ?? null;
  const created = await withTenant(tenantId, async (tx) => {
    // Unconditional: root creates need the sibling-slug serialization too — two
    // concurrent same-name ROOT creates would otherwise compute the same slug
    // and one would 23505 on categories_slug_root_idx.
    await claimCategoryTree(tx, tenantId);
    if (parentId !== null) {
      await assertTreeInvariantTx(tx, tenantId, null, parentId);
    }
    const baseSlug = slugifyCatalogName(input.name);
    return retryOnce23505(tx, async (t) => {
      const slug = await ensureUniqueSiblingSlugTx(t, tenantId, parentId, baseSlug);
      const rows = await t
        .insert(categories)
        .values({
          tenantId,
          name: input.name,
          slug,
          parentId,
          position: input.position ?? 0,
          description: input.description ?? null,
          imageUrl: input.imageUrl ?? null,
        })
        .returning();
      return rows[0]!;
    });
  });
  // §5: refresh machine translations for the new category (best-effort, no-op when off).
  await enqueueTranslateBestEffort(tenantId, "category", created.id);
  return created;
}

/**
 * Match-or-create a category PATH (root → leaf), each level matched
 * case-insensitively by NAME against existing categories under the previous
 * match; unmatched levels are auto-created (`source='manual'`, service-generated
 * slug) under the matched parent. All under the per-tenant claimCategoryTree
 * lock. Depth is capped at MAX_CATEGORY_DEPTH — a longer path is a
 * `CoreError("validation")` (surfaces as a per-row CSV/sync error, never a
 * crash). Returns the leaf id plus every level id (root-first). Used by CSV
 * import (Task 15) and sync (Task 8).
 */
export async function matchOrCreateCategoryPath(
  tenantId: string,
  path: string[],
): Promise<{ leafId: string; ids: string[] }> {
  const segments = path.map((s) => s.trim()).filter((s) => s.length > 0);
  if (segments.length === 0) {
    throw new CoreError("validation", "category path is empty");
  }
  if (segments.length > MAX_CATEGORY_DEPTH) {
    throw new CoreError(
      "validation",
      `category path depth ${segments.length} exceeds cap ${MAX_CATEGORY_DEPTH}`,
    );
  }
  const createdIds: string[] = [];
  const { ids, leafId } = await withTenant(tenantId, async (tx) => {
    await claimCategoryTree(tx, tenantId);
    const { sql } = drizzleOperators(tx);
    const collected: string[] = [];
    let parentId: string | null = null;
    for (const name of segments) {
      const found = await tx.execute(sql`
        select id::text as id from categories
         where tenant_id = ${tenantId}
           and parent_id is not distinct from ${parentId}
           and lower(name) = lower(${name})
         limit 1`);
      const matched = (found.rows[0] as { id: string } | undefined)?.id;
      let id: string;
      if (matched !== undefined) {
        id = matched;
      } else {
        const scope: string | null = parentId;
        id = await retryOnce23505<string>(tx, async (t): Promise<string> => {
          const slug = await ensureUniqueSiblingSlugTx(
            t,
            tenantId,
            scope,
            slugifyCatalogName(name),
          );
          const inserted = await t
            .insert(categories)
            .values({ tenantId, name, slug, parentId: scope, source: "manual" })
            .returning({ id: categories.id });
          return inserted[0]!.id;
        });
        createdIds.push(id);
      }
      collected.push(id);
      parentId = id;
    }
    return { ids: collected, leafId: collected[collected.length - 1]! };
  });
  // §5: machine-translate newly created categories (best-effort, no-op when off).
  for (const id of createdIds) {
    await enqueueTranslateBestEffort(tenantId, "category", id);
  }
  return { leafId, ids };
}

export async function updateCategory(
  tenantId: string,
  id: string,
  raw: unknown,
): Promise<CategoryRecord | null> {
  const patch = categoryPatchSchema.parse(raw);
  const reparent = Object.prototype.hasOwnProperty.call(patch, "parentId");
  const result = await withTenant(tenantId, async (tx) => {
    const existing = await loadCategoryTx(tx, tenantId, id);
    if (!existing) return null;

    const newName = patch.name ?? existing.name;
    const renaming = patch.name !== undefined && patch.name !== existing.name;
    const newParentId = reparent ? (patch.parentId ?? null) : existing.parentId;
    const needsReslug = reparent || renaming;

    if (reparent || renaming) {
      await claimCategoryTree(tx, tenantId);
    }
    if (reparent) {
      await assertTreeInvariantTx(tx, tenantId, id, newParentId);
    }

    const { and, eq, sql } = drizzleOperators(tx);
    return retryOnce23505(tx, async (t): Promise<CategoryRecord> => {
      const setValues: Partial<typeof categories.$inferInsert> = { updatedAt: new Date() };
      if (patch.name !== undefined) setValues.name = patch.name;
      if (reparent) setValues.parentId = newParentId;
      if (patch.position !== undefined) setValues.position = patch.position;
      if (Object.prototype.hasOwnProperty.call(patch, "description")) {
        setValues.description = patch.description ?? null;
      }
      if (Object.prototype.hasOwnProperty.call(patch, "imageUrl")) {
        setValues.imageUrl = patch.imageUrl ?? null;
      }
      if (needsReslug) {
        const scope = reparent ? newParentId : existing.parentId;
        setValues.slug = await ensureUniqueSiblingSlugTx(
          t,
          tenantId,
          scope,
          slugifyCatalogName(newName),
          id,
        );
      }
      const rows = await t
        .update(categories)
        .set(setValues)
        .where(and(eq(categories.id, id), eq(categories.tenantId, tenantId)))
        .returning();
      const updated = rows[0]!;
      // Rename refreshes products.category for products whose PRIMARY link points here.
      if (renaming) {
        await t.execute(sql`
          update products p
             set category = ${newName}, updated_at = now()
            from product_categories pc
           where pc.product_id = p.id
             and pc.category_id = ${id}
             and pc.is_primary
             and p.tenant_id = ${tenantId}
             and pc.tenant_id = ${tenantId}`);
      }
      return updated;
    });
  });
  // §5: name/description may have changed — refresh machine translations.
  if (result !== null) await enqueueTranslateBestEffort(tenantId, "category", result.id);
  return result;
}

export async function deleteCategory(
  tenantId: string,
  id: string,
): Promise<{ reparented: number; promotionsDeactivated: number } | null> {
  return withTenant(tenantId, async (tx) => {
    await claimCategoryTree(tx, tenantId);
    const existing = await loadCategoryTx(tx, tenantId, id);
    if (!existing) return null;
    const newParentId = existing.parentId;
    const { sql } = drizzleOperators(tx);

    // (1) reparent direct children into the deleted node's scope (depth only
    // decreases — no cap re-check), collision-free slug per child.
    const childRes = await tx.execute(sql`
      select id::text as id, name
        from categories
       where tenant_id = ${tenantId} and parent_id = ${id}`);
    const children = childRes.rows as Array<{ id: string; name: string }>;
    for (const child of children) {
      const newSlug = await ensureUniqueSiblingSlugTx(
        tx,
        tenantId,
        newParentId,
        slugifyCatalogName(child.name),
        child.id,
      );
      await tx.execute(sql`
        update categories
           set parent_id = ${newParentId}, slug = ${newSlug}, updated_at = now()
         where id = ${child.id} and tenant_id = ${tenantId}`);
    }

    // (2) products linked to the deleted category (denorm refresh targets).
    const linkRes = await tx.execute(sql`
      select product_id::text as product_id
        from product_categories
       where tenant_id = ${tenantId} and category_id = ${id}`);
    const affectedProductIds = (linkRes.rows as Array<{ product_id: string }>).map(
      (r) => r.product_id,
    );

    // (3) delete the row (product_categories links cascade).
    await tx.execute(sql`delete from categories where id = ${id} and tenant_id = ${tenantId}`);

    // (4) re-elect primaries + refresh products.category denorm.
    await refreshPrimaryCategoryDenormTx(tx, tenantId, affectedProductIds);

    // (5) strip the id from promotions; emptied ⇒ deactivated.
    const promotionsDeactivated = await stripCategoryFromPromotionsTx(tx, tenantId, id);

    return { reparented: children.length, promotionsDeactivated };
  });
}

/**
 * Matched node ids PLUS all recursive descendants. Segments split on `>` scope
 * to children of the previous match set (a single segment matches anywhere in
 * the tree). `[]` = no match (caller falls back to legacy ilike).
 */
export async function resolveCategoryFilter(tenantId: string, text: string): Promise<string[]> {
  // §4/§6: a bare category-id input (the admin products filter passes an id
  // directly, same helper the agent filter uses) short-circuits to that id +
  // its descendants. An id NOT present in this tenant's tree resolves to `[]`
  // (belt against a cross-tenant/nonexistent id — never expands a foreign row).
  const trimmed = text.trim();
  if (z.uuid().safeParse(trimmed).success) {
    return withTenant(tenantId, async (tx) => {
      const { sql } = drizzleOperators(tx);
      const exists = await tx.execute(sql`
        select 1 from categories
         where tenant_id = ${tenantId} and id = ${trimmed} limit 1`);
      if (exists.rows.length === 0) return [];
      const expanded = await expandCategoryDescendantsTx(tx, tenantId, [trimmed]);
      return [...expanded];
    });
  }
  const segments = text
    .split(">")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (segments.length === 0) return [];
  return withTenant(tenantId, async (tx) => {
    const { sql } = drizzleOperators(tx);
    const first = await tx.execute(sql`
      select id::text as id from categories
       where tenant_id = ${tenantId}
         and (lower(name) = ${segments[0]} or lower(slug) = ${segments[0]})`);
    let matchIds = (first.rows as Array<{ id: string }>).map((r) => r.id);
    for (let i = 1; i < segments.length && matchIds.length > 0; i++) {
      const seg = segments[i]!;
      const res = await tx.execute(sql`
        select id::text as id from categories
         where tenant_id = ${tenantId}
           and parent_id in ${matchIds}
           and (lower(name) = ${seg} or lower(slug) = ${seg})`);
      matchIds = (res.rows as Array<{ id: string }>).map((r) => r.id);
    }
    if (matchIds.length === 0) return [];
    const expanded = await expandCategoryDescendantsTx(tx, tenantId, matchIds);
    return [...expanded];
  });
}

/** Full category tree with per-node productCount. Cycle-proof JS assembly (belt). */
export async function listCategoryTree(tenantId: string): Promise<CategoryTreeNode[]> {
  return withTenant(tenantId, async (tx) => {
    const { eq, sql } = drizzleOperators(tx);
    const rows = await tx
      .select({
        category: categories,
        productCount: sql<number>`coalesce((
          select count(*) from product_categories pc
           where pc.tenant_id = ${categories.tenantId} and pc.category_id = ${categories.id}
        ), 0)::int`,
      })
      .from(categories)
      .where(eq(categories.tenantId, tenantId))
      .orderBy(categories.position, categories.name);

    const nodeById = new Map<string, CategoryTreeNode>();
    for (const r of rows) {
      nodeById.set(r.category.id, {
        ...r.category,
        productCount: Number(r.productCount),
        children: [],
      });
    }
    const roots: CategoryTreeNode[] = [];
    for (const node of nodeById.values()) {
      const parentId = node.parentId;
      if (parentId && nodeById.has(parentId) && !wouldCycle(node.id, parentId, nodeById)) {
        nodeById.get(parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  });
}

/** Belt: would attaching `nodeId` under `parentId` close a cycle in the assembled map? */
function wouldCycle(
  nodeId: string,
  parentId: string,
  nodeById: Map<string, CategoryTreeNode>,
): boolean {
  let cursor: string | null = parentId;
  for (let guard = 0; cursor && guard <= MAX_CATEGORY_DEPTH + 1; guard++) {
    if (cursor === nodeId) return true;
    cursor = nodeById.get(cursor)?.parentId ?? null;
  }
  return false;
}
