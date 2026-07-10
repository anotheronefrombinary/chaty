/**
 * @chaty/core/catalog — SPEC §11.2 catalog sync (the dispatcher + contracts).
 * Rides the @chaty/core root barrel (exports map frozen).
 *
 * What ships here: the CatalogAdapter registry interface, the mark-and-sweep
 * syncCatalog dispatcher (upserts through the existing createProduct/
 * updateProduct service, with the wipeout guard), the shared normalization
 * helpers every adapter reuses, the connection resolver, and a MockCatalogAdapter
 * for tests. Concrete platform adapters (Woo/Shopify/CS-Cart) are separate.
 */
export * from "./types";
export * from "./registry";
export * from "./resolve";
export * from "./sync";
export * from "./normalize";
export * from "./mock-adapter";

// Concrete catalog adapters (phase 3, §11.2). Each module self-registers its
// adapter on the process-wide catalogAdapterRegistry as an import side effect, so
// any `import "@chaty/core"` (worker boot, the "Sync now" API) makes syncCatalog
// find a real adapter instead of returning { status:'skipped', reason:'no_adapter' }.
// These are SIDE-EFFECT imports (not `export *`): the three adapters share internal
// helper names (toMoney/htmlToText/basicAuthHeader/MAX_PRODUCT_PAGES) that would
// collide under star re-export (TS2308). Nothing outside the adapter dirs imports
// their classes/helpers from the root barrel — registration is the only contract —
// so importing for effect keeps the barrel namespace clean and collision-free.
// (core has no `sideEffects:false`; the worker runs via tsx, so these always eval.)
import "./woocommerce";
import "./shopify";
import "./cscart";
