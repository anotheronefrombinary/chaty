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
  type AppliesTo,
  type BxgyConfig,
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
