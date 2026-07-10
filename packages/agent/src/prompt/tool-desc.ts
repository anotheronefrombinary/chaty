/**
 * computeToolDesc — the dynamic `search_products` tool description
 * (TENANT_TOOL_DESC, SPEC §4). Given a tenant, returns this store's distinct
 * filterable attribute keys, product option names, and categories as one line:
 *
 *   "Filterable attributes: gender, material · Options: Color, Size · Categories: loafers, running"
 *
 * rendered into the search_products description so the model knows which
 * filters exist for THIS store and asks the right narrowing questions instead
 * of generic ones.
 *
 * Cache discipline (§4/§17.2): recompute this at CATALOG SYNC time, not per
 * request — the result feeds the per-tenant cache prefix (render.ts), so it
 * must change only when the catalog changes. This module exposes the pure
 * computation; caching/when-to-recompute is the caller's concern.
 *
 * Isolation: reads go through @chaty/core's `listProducts`, which opens its own
 * withTenant transaction (RLS-bound app role) per SPEC §3 — no bare db here.
 * (`@chaty/agent` does not declare drizzle-orm, so raw SQL is not an option;
 * the sanctioned service is also the right layer.)
 *
 * Normalization contract it relies on (§11.2, @chaty/core/normalize):
 *  - attribute KEYS are canonical lowercase; `<key>_display` copies are
 *    EXCLUDED here (that namespace is display-only, never a filter);
 *  - product option NAMES keep display casing (they are the display source);
 *  - categories are stored as written.
 */
import { DISPLAY_SUFFIX, listProducts } from "@chaty/core";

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
 * Deduplicate case-insensitively (keeping the first-seen display form) and
 * sort case-insensitively — so the output is deterministic regardless of row
 * order, which keeps the tenant cache prefix stable.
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

/** Page size for the sync-time catalog scan (max allowed by listProductsQuerySchema). */
const SCAN_PAGE_SIZE = 100;

/**
 * Scan a tenant's ACTIVE catalog and collect its distinct attribute keys,
 * option names, and categories. Pages through @chaty/core `listProducts`
 * (active-only) — this is a sync-time computation, not a per-request one.
 */
export async function computeToolDescParts(tenantId: string): Promise<ToolDescParts> {
  const attributeKeys: string[] = [];
  const optionNames: string[] = [];
  const categories: string[] = [];

  let page = 1;
  // Hard page ceiling as a belt against a bad `total` — 100k active products is
  // far past any v1 catalog; the `total` check below is the real terminator.
  for (let guard = 0; guard < 1000; guard++) {
    const result = await listProducts(tenantId, {
      active: true,
      page,
      pageSize: SCAN_PAGE_SIZE,
    });
    for (const product of result.items) {
      attributeKeys.push(...attributeKeysOf(product.attributes));
      optionNames.push(...optionNamesOf(product.options));
      if (typeof product.category === "string" && product.category.trim() !== "") {
        categories.push(product.category);
      }
    }
    if (result.items.length < SCAN_PAGE_SIZE || page * SCAN_PAGE_SIZE >= result.total) {
      break;
    }
    page++;
  }

  return {
    attributeKeys: distinctDisplay(attributeKeys),
    optionNames: distinctDisplay(optionNames),
    categories: distinctDisplay(categories),
  };
}

/**
 * TENANT_TOOL_DESC for a tenant (SPEC §4). Recompute at catalog sync; feed the
 * result into renderSystemPrompt's `toolDesc` option.
 */
export async function computeToolDesc(tenantId: string): Promise<string> {
  return formatToolDesc(await computeToolDescParts(tenantId));
}
