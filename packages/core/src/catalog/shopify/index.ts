/**
 * @chaty/core catalog · Shopify adapter (§11.2).
 *
 * Importing this module SELF-REGISTERS the ShopifyAdapter into the process-wide
 * catalogAdapterRegistry — the "concrete adapters register on import" pattern the
 * foundation's registry + the worker's sync job expect. For that to take effect
 * at runtime, this module must be in the worker's import graph on boot.
 *
 * WIRING (flagged to the integrator — catalog/index.ts is outside this adapter's
 * assigned dir): add `export * from "./shopify";` to
 * packages/core/src/catalog/index.ts (it rides the frozen root barrel, so any
 * `import "@chaty/core"` — including worker boot — then registers the adapter).
 * Alternatively `import "@chaty/core/…/catalog/shopify"` at worker boot. Until
 * then syncCatalog for a shopify connection returns
 * { status:'skipped', reason:'no_adapter' } — a clean no-op.
 */
import { catalogAdapterRegistry, type CatalogAdapterRegistry } from "../registry";
import { ShopifyAdapter } from "./adapter";

/** The singleton Shopify adapter instance. */
export const shopifyAdapter = new ShopifyAdapter();

/** Register the Shopify adapter into a registry (default: the global one). */
export function registerShopifyAdapter(
  registry: CatalogAdapterRegistry = catalogAdapterRegistry,
): ShopifyAdapter {
  registry.register(shopifyAdapter);
  return shopifyAdapter;
}

// Side-effect: self-register into the process-wide registry on import.
registerShopifyAdapter();

export * from "./types";
export * from "./map";
export * from "./client";
export * from "./adapter";
