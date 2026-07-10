/**
 * CatalogAdapter registry (§11.2). Concrete adapters (WooCommerce → Shopify →
 * CS-Cart) register themselves; syncCatalog resolves the adapter by platform.
 * An empty registry is the phase-3 starting state — syncCatalog for an
 * unregistered platform is a clean skip, never a crash.
 */
import type { CatalogAdapter, CatalogPlatform } from "./types";

export class CatalogAdapterRegistry {
  private readonly adapters = new Map<CatalogPlatform, CatalogAdapter>();

  register(adapter: CatalogAdapter): CatalogAdapter {
    this.adapters.set(adapter.platform, adapter);
    return adapter;
  }

  get(platform: CatalogPlatform): CatalogAdapter | undefined {
    return this.adapters.get(platform);
  }

  has(platform: CatalogPlatform): boolean {
    return this.adapters.has(platform);
  }

  platforms(): CatalogPlatform[] {
    return [...this.adapters.keys()];
  }
}

/** Process-wide default registry (concrete adapter modules register on import). */
export const catalogAdapterRegistry = new CatalogAdapterRegistry();
