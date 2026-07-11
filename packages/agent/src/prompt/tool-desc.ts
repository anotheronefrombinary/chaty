/**
 * TENANT_TOOL_DESC (SPEC §4) — the dynamic `search_products` description.
 *
 * The computation now lives in @chaty/core (products/tool-desc.ts): it is a
 * catalog-domain concern, and core is the only place that can BOTH persist the
 * cache to tenants.settings.tool_desc at catalog-change time AND be reused by the
 * request path without a circular @chaty/agent dependency. This module keeps the
 * historical @chaty/agent/prompt surface (computeToolDesc / computeToolDescParts /
 * formatToolDesc / ToolDescParts) so render.ts, run.ts, and callers import it from
 * here unchanged.
 *
 * The recompute is now a PRODUCTS-ONLY projection (three columns of active
 * products) — it never paginates variants, which is what made the old
 * per-message request-path scan expensive. The run loop reads the persisted cache
 * (tenants.settings.tool_desc) first and only falls back to this recompute on a
 * cache miss (see run.ts resolveToolDesc).
 */
export {
  computeToolDesc,
  computeToolDescParts,
  formatToolDesc,
  type ToolDescParts,
} from "@chaty/core";
