/**
 * WooCommerceAdapter — the concrete CatalogAdapter for §11.2 ("Easiest, build
 * first"). It fetches a store's catalog over the WooCommerce REST API v3 and
 * returns NormalizedProduct[]; the foundation's syncCatalog dispatcher does the
 * upsert (createProduct/updateProduct) + mark-and-sweep. This adapter never
 * touches the DB and never re-implements the upsert.
 *
 * Flow per fetchProducts:
 *   1. validate the tenant's decrypted credentials (invalid → throw → the
 *      dispatcher marks the connection failed, a clear failed-connection);
 *   2. fetch the store currency once (GET /settings/general → woocommerce_currency)
 *      — non-fatal: on failure we keep the connection's last-known currency and log;
 *   3. page through GET /products (published only); for each `variable` product,
 *      page through GET /products/{id}/variations;
 *   4. map each product per §11.2 (map.ts). Grouped/external/other types and
 *      unpriceable/optionless rows are skipped with a structured warning row via
 *      ctx.logger — the dispatcher's per-connection sync log surfaces them.
 *
 * Credential-gated exactly like OpenAI: no platform creds exist here — each
 * tenant supplies their own consumer key/secret. All live HTTP goes through the
 * injectable ctx.fetchImpl, so the whole path is testable against a mock.
 */
import type {
  CatalogAdapter,
  CatalogFetchContext,
  CatalogPlatform,
  NormalizedCategoryNode,
  NormalizedProduct,
} from "../types";
import { defaultWooFetch, WooRestClient, buildBaseUrl, basicAuthHeader } from "./client";
import { mapWooProduct, type WooMapContext } from "./map";
import { wooCredentialsSchema, type WooCategory } from "./types";

export class WooCommerceAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform = "woocommerce";

  /**
   * Build a REST client from decrypted creds, or throw a clear failed-connection
   * error (never a crash) — the dispatcher records status='failed'.
   */
  private client(creds: Record<string, unknown>, ctx: CatalogFetchContext): WooRestClient {
    const parsed = wooCredentialsSchema.safeParse(creds);
    if (!parsed.success) {
      throw new Error(
        "woocommerce: invalid credentials — need { consumerKey, consumerSecret, storeUrl }",
      );
    }
    const { consumerKey, consumerSecret, storeUrl } = parsed.data;
    return new WooRestClient({
      baseUrl: buildBaseUrl(storeUrl),
      authHeader: basicAuthHeader(consumerKey, consumerSecret),
      http: ctx.fetchImpl ?? defaultWooFetch,
    });
  }

  /**
   * §3 category tree from `GET /products/categories`. `parent: 0` (root) → no
   * parentExternalId; siblings keep the store's `menu_order` where present via
   * the (absent-here) position — Woo core omits it from this endpoint, so we
   * leave position undefined and let the tree upsert order by name.
   */
  async fetchCategories(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedCategoryNode[]> {
    const client = this.client(creds, ctx);
    const cats = await client.listAllCategories();
    const out: NormalizedCategoryNode[] = [];
    for (const c of cats) {
      const name = c.name?.trim();
      if (!name || c.id === undefined) continue;
      out.push({
        externalId: String(c.id),
        name,
        ...(c.parent !== undefined && c.parent !== 0 ? { parentExternalId: String(c.parent) } : {}),
      });
    }
    return out;
  }

  async fetchProducts(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedProduct[]> {
    const client = this.client(creds, ctx);

    const log = ctx.logger;
    const warn = (message: string): void =>
      log?.({ event: "sync_skip", platform: "woocommerce", message });

    // (2) currency — once per sync, non-fatal. Keep the last-known currency as a
    // fallback so a transient settings failure never wipes a good value.
    let currency: string | null = ctx.currency ?? null;
    try {
      const fetched = await client.fetchCurrency();
      if (fetched !== null) {
        currency = fetched;
      } else {
        log?.({ event: "sync_currency_unresolved", platform: "woocommerce" });
      }
    } catch (err) {
      log?.({
        event: "sync_currency_error",
        platform: "woocommerce",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // (3) taxonomy + measurement units — fetched once, threaded into the mapper.
    // A category set gives each product's categories[] its parentExternalId; the
    // store units convert weight/dimensions. Non-fatal: a failure defaults + logs.
    const categoryById = new Map<number, WooCategory>();
    try {
      for (const c of await client.listAllCategories()) {
        if (c.id !== undefined) categoryById.set(c.id, c);
      }
    } catch (err) {
      log?.({
        event: "sync_categories_error",
        platform: "woocommerce",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    let weightUnit = "kg";
    let dimensionUnit = "cm";
    try {
      const units = await client.fetchMeasurementUnits();
      weightUnit = units.weightUnit;
      dimensionUnit = units.dimensionUnit;
    } catch (err) {
      log?.({
        event: "sync_units_error",
        platform: "woocommerce",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const mapCtx: WooMapContext = { categoryById, weightUnit, dimensionUnit };

    // (4) products (+ variations for variable/grouped-none) → NormalizedProduct[].
    const products = await client.listAllProducts();
    const out: NormalizedProduct[] = [];
    for (const product of products) {
      const type = (product.type ?? "simple").trim().toLowerCase();
      const variations =
        type === "variable" ? await client.listAllVariations(product.id) : null;
      const normalized = mapWooProduct(product, variations, currency, warn, mapCtx);
      if (normalized !== null) out.push(normalized);
    }
    return out;
  }
}
