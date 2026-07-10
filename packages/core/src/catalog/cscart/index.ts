/**
 * @chaty/core catalog · CS-Cart adapter (§11.2).
 *
 * Importing this module SELF-REGISTERS the CsCartAdapter into the process-wide
 * catalogAdapterRegistry — the "concrete adapters register on import" pattern the
 * foundation's registry + the worker's sync job expect. For that to take effect
 * at runtime, this module must be in the worker's import graph on boot.
 *
 * WIRING (flagged to the integrator — catalog/index.ts is outside this adapter's
 * assigned dir): add `export * from "./cscart";` to
 * packages/core/src/catalog/index.ts (it rides the frozen root barrel, so any
 * `import "@chaty/core"` — including worker boot — then registers the adapter).
 * Alternatively `import "@chaty/core/…/catalog/cscart"` at worker boot. Until
 * then syncCatalog for a cscart connection returns
 * { status:'skipped', reason:'no_adapter' } — a clean no-op.
 */
import { catalogAdapterRegistry, type CatalogAdapterRegistry } from "../registry";
import { CsCartAdapter } from "./adapter";

/** The singleton CS-Cart adapter instance. */
export const csCartAdapter = new CsCartAdapter();

/** Register the CS-Cart adapter into a registry (default: the global one). */
export function registerCsCartAdapter(
  registry: CatalogAdapterRegistry = catalogAdapterRegistry,
): CsCartAdapter {
  registry.register(csCartAdapter);
  return csCartAdapter;
}

// Side-effect: self-register into the process-wide registry on import.
registerCsCartAdapter();

export * from "./types";
export * from "./map";
export * from "./client";
export * from "./adapter";
