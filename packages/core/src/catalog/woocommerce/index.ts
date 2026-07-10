/**
 * @chaty/core catalog · WooCommerce adapter (§11.2).
 *
 * Importing this module SELF-REGISTERS the WooCommerceAdapter into the
 * process-wide catalogAdapterRegistry — the "concrete adapters register on
 * import" pattern the foundation's registry + the worker's sync job (apps/worker
 * jobs/sync.ts, lines 18–22) expect. For that to take effect at runtime, this
 * module must be in the worker's import graph on boot.
 *
 * WIRING (flagged to the integrator — outside this adapter's assigned dir):
 * add `export * from "./woocommerce";` to packages/core/src/catalog/index.ts (it
 * rides the frozen root barrel, so any `import "@chaty/core"` — including worker
 * boot — then registers the adapter). Alternatively `import
 * "@chaty/core/…/catalog/woocommerce"` at worker boot. Until then syncCatalog
 * returns { status:'skipped', reason:'no_adapter' } — a clean no-op.
 */
import { catalogAdapterRegistry, type CatalogAdapterRegistry } from "../registry";
import { WooCommerceAdapter } from "./adapter";

/** The singleton WooCommerce adapter instance. */
export const wooCommerceAdapter = new WooCommerceAdapter();

/** Register the WooCommerce adapter into a registry (default: the global one). */
export function registerWooCommerceAdapter(
  registry: CatalogAdapterRegistry = catalogAdapterRegistry,
): WooCommerceAdapter {
  registry.register(wooCommerceAdapter);
  return wooCommerceAdapter;
}

// Side-effect: self-register into the process-wide registry on import.
registerWooCommerceAdapter();

export * from "./types";
export * from "./map";
export * from "./client";
export * from "./adapter";
