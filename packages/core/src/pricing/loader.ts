/**
 * v1.3 §2 promotion loader — the DB side of the pricing engine.
 *
 * `loadActivePromotionsTx` is the tx-threaded CORE: it runs the SELECT and the
 * category descendant-expansion on the PASSED `tx` (no `withTenant` of its own),
 * so callers already inside a transaction (Task 7 `priceAndPromote`) share ONE
 * snapshot and ONE pool connection (no nested acquire under load).
 * `loadActivePromotions` is the thin out-of-transaction wrapper for summary
 * callers (Task 12).
 *
 * Rows failing zod parse (bad stored config/applies_to) are SKIPPED with a
 * console.warn — a bad promotion must never crash an order. categories scopes
 * (appliesTo AND bxgy config.buyScope/config.getScope) are descendant-expanded
 * on the loader side so the PURE engine only does set membership; the expanded
 * ids are written back into `appliesTo.ids` and, for bxgy rows, into
 * `config.buyScope.ids`/`config.getScope.ids` (the engine reads scopes from
 * config — there are NO top-level scope copies). Expansion is memoized per
 * distinct root id-set so each scope maps to ITS OWN descendants (a shared
 * flat union would leak one scope's subtree into another).
 */
import { withTenant, type TenantTx } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { expandCategoryDescendantsTx } from "../taxonomy/categories";
import type { LoadedPromotion } from "./apply";
import {
  appliesToSchema,
  CONFIG_SCHEMAS,
  type AmountOffConfig,
  type AppliesTo,
  type BxgyConfig,
  type CartAmountConfig,
  type CartPercentConfig,
  type PercentOffConfig,
  type PromotionConfig,
  type PromotionType,
} from "./promotions";

/** Type alias (not an interface) so it gets an implicit index signature and the
 *  `res.rows as PromotionRow[]` cast from `Record<string, unknown>[]` is allowed. */
type PromotionRow = {
  id: string;
  name: string;
  code: string | null;
  type: string;
  config: unknown;
  appliesTo: unknown;
};

export async function loadActivePromotionsTx(
  tx: TenantTx,
  tenantId: string,
  now: Date,
): Promise<LoadedPromotion[]> {
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    select id::text as id, name, code, type, config, applies_to as "appliesTo"
      from promotions
     where tenant_id = ${tenantId}
       and active = true
       and (starts_at is null or starts_at <= ${now})
       and (ends_at is null or ends_at >= ${now})
     order by id asc
  `);

  // One expansion per distinct root id-set (the engine never expands).
  const memo = new Map<string, string[]>();
  const expand = async (ids: readonly string[]): Promise<string[]> => {
    const key = [...ids].sort().join(",");
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const expanded = [...(await expandCategoryDescendantsTx(tx, tenantId, ids))];
    memo.set(key, expanded);
    return expanded;
  };
  const expandScope = async (scope: AppliesTo): Promise<AppliesTo> =>
    scope.scope === "categories" ? { scope: "categories", ids: await expand(scope.ids) } : scope;

  const out: LoadedPromotion[] = [];
  for (const row of res.rows as PromotionRow[]) {
    const configSchema = CONFIG_SCHEMAS[row.type as PromotionType];
    if (configSchema === undefined) {
      console.warn(`loadActivePromotions: unknown promotion type "${row.type}" (id=${row.id}) — skipped`);
      continue;
    }
    const parsedConfig = configSchema.safeParse(row.config);
    if (!parsedConfig.success) {
      console.warn(`loadActivePromotions: invalid config for promotion ${row.id} — skipped`);
      continue;
    }
    const parsedApplies = appliesToSchema.safeParse(row.appliesTo);
    if (!parsedApplies.success) {
      console.warn(`loadActivePromotions: invalid applies_to for promotion ${row.id} — skipped`);
      continue;
    }

    const type = row.type as PromotionType;
    let config = parsedConfig.data as PromotionConfig;
    if (type === "bxgy") {
      const cfg = config as BxgyConfig;
      config = {
        ...cfg,
        buyScope: await expandScope(cfg.buyScope),
        getScope: await expandScope(cfg.getScope),
      };
    }

    out.push({
      id: row.id,
      name: row.name,
      type,
      code: row.code,
      config,
      appliesTo: await expandScope(parsedApplies.data),
    });
  }
  return out;
}

export function loadActivePromotions(tenantId: string, now: Date): Promise<LoadedPromotion[]> {
  return withTenant(tenantId, (tx) => loadActivePromotionsTx(tx, tenantId, now));
}

// ---------------------------------------------------------------------------
// §2 summary templates (Task 12) — DETERMINISTIC English, one per type. The
// free_shipping summary IS the §2 step-5 evidence template (`free shipping:
// <name>`), always English so the §16.4 evidence regex matches. Codes are NEVER
// interpolated (get_active_promotions returns only hasCode). No money/float
// math: money-bearing configs already carry numeric(12,2) strings.
// ---------------------------------------------------------------------------

/** numeric percent → bare string (10 → "10", 12.5 → "12.5") for a "<n>% off" template. */
function pct(n: number): string {
  return String(n);
}

export function promotionSummary(p: {
  type: PromotionType;
  config: PromotionConfig;
  name: string;
}): string {
  switch (p.type) {
    case "percent_off":
      return `${pct((p.config as PercentOffConfig).percent)}% off`;
    case "amount_off": {
      const c = p.config as AmountOffConfig;
      return `${c.amount} ${c.currency} off`;
    }
    case "bxgy": {
      const c = p.config as BxgyConfig;
      return `buy ${c.buyQty} get ${c.getQty} at ${pct(c.getPercent)}% off`;
    }
    case "cart_percent": {
      const c = p.config as CartPercentConfig;
      return c.minSubtotal !== undefined && c.currency !== undefined
        ? `${pct(c.percent)}% off orders over ${c.minSubtotal} ${c.currency}`
        : `${pct(c.percent)}% off the order`;
    }
    case "cart_amount": {
      const c = p.config as CartAmountConfig;
      return c.minSubtotal !== undefined
        ? `${c.amount} ${c.currency} off orders over ${c.minSubtotal} ${c.currency}`
        : `${c.amount} ${c.currency} off`;
    }
    case "free_shipping":
      return `free shipping: ${p.name}`;
  }
}

/** Human window string for a promotion's active period, or null when unbounded. */
function promotionWindow(startsAt: Date | null, endsAt: Date | null): string | null {
  const d = (x: Date): string => x.toISOString().slice(0, 10);
  if (startsAt !== null && endsAt !== null) return `${d(startsAt)} – ${d(endsAt)}`;
  if (endsAt !== null) return `until ${d(endsAt)}`;
  if (startsAt !== null) return `from ${d(startsAt)}`;
  return null;
}

/** The §2 scope facets of a single product (brand, ANY category, external flag). */
interface ProductScope {
  productId: string;
  brandId: string | null;
  categoryIds: readonly string[];
  isExternal: boolean;
}

/** Set-membership scope match (mirrors the pure engine's matchesScope for a product). */
function scopeMatchesProduct(scope: AppliesTo, product: ProductScope): boolean {
  switch (scope.scope) {
    case "all":
      return !product.isExternal;
    case "products":
      return scope.ids.includes(product.productId);
    case "brands":
      return product.brandId !== null && scope.ids.includes(product.brandId);
    case "categories":
      return product.categoryIds.some((id) => scope.ids.includes(id));
  }
}

/** Whether a loaded promotion applies to this product (bxgy uses buy∪get scopes). */
function promotionAppliesToProduct(p: LoadedPromotion, product: ProductScope): boolean {
  if (p.type === "bxgy") {
    const cfg = p.config as BxgyConfig;
    return (
      scopeMatchesProduct(cfg.buyScope, product) || scopeMatchesProduct(cfg.getScope, product)
    );
  }
  return scopeMatchesProduct(p.appliesTo, product);
}

export interface ProductPromotionSummary {
  name: string;
  type: PromotionType;
  summary: string;
  window: string | null;
}

/**
 * Task 12 — active promotions that scope-match one product, each with a
 * deterministic §2 English summary + human window. Wraps loadActivePromotionsTx
 * on ONE shared tx with the product's scope-facet read.
 */
export function listPromotionsForProduct(
  tenantId: string,
  productId: string,
): Promise<ProductPromotionSummary[]> {
  return withTenant(tenantId, async (tx) => {
    const now = new Date();
    const promos = await loadActivePromotionsTx(tx, tenantId, now);
    if (promos.length === 0) return [];

    const { sql } = drizzleOperators(tx);
    const res = await tx.execute(sql`
      select p.brand_id::text as brand_id,
             (p.product_type = 'external') as is_external,
             coalesce(
               array_agg(pc.category_id::text) filter (where pc.category_id is not null),
               '{}'
             ) as category_ids
        from products p
        left join product_categories pc
          on pc.product_id = p.id and pc.tenant_id = ${tenantId}
       where p.tenant_id = ${tenantId} and p.id = ${productId}
       group by p.id, p.brand_id, p.product_type`);
    const row = res.rows[0] as
      | { brand_id: string | null; is_external: boolean; category_ids: string[] | null }
      | undefined;
    if (row === undefined) return [];
    const product: ProductScope = {
      productId,
      brandId: row.brand_id,
      categoryIds: row.category_ids ?? [],
      isExternal: row.is_external === true,
    };

    // Fetch the promotions' own windows (loadActivePromotions drops starts/ends).
    const windowRes = await tx.execute(sql`
      select id::text as id, starts_at as "startsAt", ends_at as "endsAt"
        from promotions where tenant_id = ${tenantId} and active = true`);
    const windows = new Map<string, string | null>();
    for (const w of windowRes.rows as Array<{
      id: string;
      startsAt: Date | string | null;
      endsAt: Date | string | null;
    }>) {
      const s = w.startsAt === null ? null : new Date(w.startsAt);
      const e = w.endsAt === null ? null : new Date(w.endsAt);
      windows.set(w.id, promotionWindow(s, e));
    }

    return promos
      .filter((p) => promotionAppliesToProduct(p, product))
      .map((p) => ({
        name: p.name,
        type: p.type,
        summary: promotionSummary(p),
        window: windows.get(p.id) ?? null,
      }));
  });
}

export interface ActivePromotionSummary {
  name: string;
  type: PromotionType;
  summary: string;
  hasCode: boolean;
}

/**
 * Task 12 — every active promotion, summarized for get_active_promotions. Returns
 * ONLY hasCode (never the code value) so a secret coupon string can never leak
 * through the agent's JSON.
 */
export function listActivePromotionSummaries(
  tenantId: string,
): Promise<ActivePromotionSummary[]> {
  return withTenant(tenantId, async (tx) => {
    const promos = await loadActivePromotionsTx(tx, tenantId, new Date());
    return promos.map((p) => ({
      name: p.name,
      type: p.type,
      summary: promotionSummary(p),
      hasCode: p.code !== null,
    }));
  });
}
