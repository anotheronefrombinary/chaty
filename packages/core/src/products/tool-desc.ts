/**
 * TENANT_TOOL_DESC — the dynamic `search_products` tool description (SPEC §4).
 * Given a tenant, this store's distinct filterable attribute keys, product
 * option names, and categories as one line:
 *
 *   "Filterable attributes: gender, material · Options: Color, Size · Categories: loafers, running"
 *
 * rendered into the search_products description so the model knows which filters
 * exist for THIS store and asks the right narrowing questions.
 *
 * CACHE DISCIPLINE (§4/§17.2): this is recomputed at CATALOG-CHANGE time
 * (catalog sync + product create/update/deactivate + CSV import) and PERSISTED to
 * tenants.settings.tool_desc — never per request. getTenantByPublicKey loads the
 * cached line into the runAgent input, so the request path never scans the
 * catalog. The on-demand recompute below is a PRODUCTS-ONLY projection (three
 * columns of the active `products` rows) — it never paginates variants, unlike
 * the old listProducts-based scan the agent used to run on every message.
 *
 * Normalization contract it relies on (§11.2, @chaty/core/normalize):
 *  - attribute KEYS are canonical lowercase; `<key>_display` copies are EXCLUDED
 *    (that namespace is display-only, never a filter);
 *  - product option NAMES keep display casing (they are the display source);
 *  - categories are stored as written.
 */
import { products, tenants, withTenant } from "@chaty/db";
import { and, eq, sql } from "drizzle-orm";
import { DISPLAY_SUFFIX } from "./normalize";

/** tenants.settings key the cached TENANT_TOOL_DESC line is stored under. */
export const TOOL_DESC_SETTINGS_KEY = "tool_desc";

/** The three distinct dimensions that make up TENANT_TOOL_DESC. */
export interface ToolDescParts {
  /** Distinct attribute keys (canonical lowercase; `_display` copies excluded). */
  attributeKeys: string[];
  /** Distinct product option names (display casing). */
  optionNames: string[];
  /** Distinct product categories. */
  categories: string[];
}

/** Placeholder shown when a dimension has no values yet — keeps the format stable. */
const NONE = "none";

/**
 * Assemble the TENANT_TOOL_DESC line from its parts. Pure and deterministic —
 * safe to unit-test without a database.
 */
export function formatToolDesc(parts: ToolDescParts): string {
  const attrs = parts.attributeKeys.length > 0 ? parts.attributeKeys.join(", ") : NONE;
  const opts = parts.optionNames.length > 0 ? parts.optionNames.join(", ") : NONE;
  const cats = parts.categories.length > 0 ? parts.categories.join(", ") : NONE;
  return `Filterable attributes: ${attrs} · Options: ${opts} · Categories: ${cats}`;
}

/**
 * Deduplicate case-insensitively (keeping the first-seen display form) and sort
 * case-insensitively — so the output is deterministic regardless of row order,
 * which keeps the tenant cache prefix stable.
 */
function distinctDisplay(values: Iterable<string>): string[] {
  const byKey = new Map<string, string>();
  for (const raw of values) {
    const v = raw.trim();
    if (v === "") continue;
    const key = v.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, v);
  }
  return [...byKey.values()].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : 0;
  });
}

/** Attribute keys of a jsonb attributes map, excluding the display-only `_display` namespace. */
function attributeKeysOf(attributes: unknown): string[] {
  if (typeof attributes !== "object" || attributes === null || Array.isArray(attributes)) {
    return [];
  }
  return Object.keys(attributes as Record<string, unknown>).filter(
    (key) => !key.endsWith(DISPLAY_SUFFIX),
  );
}

/** Option names from a jsonb options array ([{name, values}, …]). */
function optionNamesOf(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  const out: string[] = [];
  for (const option of options) {
    if (typeof option === "object" && option !== null && !Array.isArray(option)) {
      const name = (option as Record<string, unknown>)["name"];
      if (typeof name === "string") out.push(name);
    }
  }
  return out;
}

/**
 * Scan a tenant's ACTIVE catalog and collect its distinct attribute keys, option
 * names, and categories. PRODUCTS-ONLY projection — a single SELECT of three
 * columns over active products, no variants fetched, no relevance/count work.
 * This is a catalog-change-time (or cache-miss fallback) computation, never a
 * per-request one.
 */
export async function computeToolDescParts(tenantId: string): Promise<ToolDescParts> {
  const rows = await withTenant(tenantId, (tx) =>
    tx
      .select({
        attributes: products.attributes,
        options: products.options,
        category: products.category,
      })
      .from(products)
      .where(and(eq(products.tenantId, tenantId), eq(products.active, true))),
  );

  const attributeKeys: string[] = [];
  const optionNames: string[] = [];
  const categories: string[] = [];
  for (const p of rows) {
    attributeKeys.push(...attributeKeysOf(p.attributes));
    optionNames.push(...optionNamesOf(p.options));
    if (typeof p.category === "string" && p.category.trim() !== "") {
      categories.push(p.category);
    }
  }

  return {
    attributeKeys: distinctDisplay(attributeKeys),
    optionNames: distinctDisplay(optionNames),
    categories: distinctDisplay(categories),
  };
}

/**
 * TENANT_TOOL_DESC for a tenant (SPEC §4). Recompute at catalog change; the
 * result is what refreshTenantToolDesc persists and what renderSystemPrompt's
 * `toolDesc` option consumes.
 */
export async function computeToolDesc(tenantId: string): Promise<string> {
  return formatToolDesc(await computeToolDescParts(tenantId));
}

/**
 * Recompute the TENANT_TOOL_DESC line and PERSIST it to tenants.settings.tool_desc
 * (SPEC §4/§17.2 sync-time cache). The jsonb merge (`settings || {tool_desc}`) is a
 * single row-locked UPDATE, so it sets/overwrites only the tool_desc key and never
 * clobbers other settings. tenants is the tenant ROOT (no RLS); the app role holds
 * UPDATE and the write is scoped by `id = tenantId` — same path as the credit
 * reservation's `update tenants`. Returns the persisted line.
 */
export async function refreshTenantToolDesc(tenantId: string): Promise<string> {
  const desc = await computeToolDesc(tenantId);
  await withTenant(tenantId, (tx) =>
    tx
      .update(tenants)
      .set({
        settings: sql`coalesce(${tenants.settings}, '{}'::jsonb) || jsonb_build_object(${TOOL_DESC_SETTINGS_KEY}::text, ${desc}::text)`,
      })
      .where(eq(tenants.id, tenantId)),
  );
  return desc;
}

/**
 * Best-effort refresh for the write paths (catalog sync, product create/update/
 * deactivate, CSV import): a facet-cache refresh must NEVER fail a catalog write.
 * Mirrors syncProductPointerBestEffort's posture (post-commit, swallow+log).
 */
export async function refreshTenantToolDescBestEffort(tenantId: string): Promise<void> {
  try {
    await refreshTenantToolDesc(tenantId);
  } catch (err) {
    console.error(`tool-desc cache refresh failed for tenant ${tenantId}:`, err);
  }
}
