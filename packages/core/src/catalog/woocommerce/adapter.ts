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
  NormalizedProduct,
} from "../types";
import { defaultWooFetch, WooRestClient, buildBaseUrl, basicAuthHeader } from "./client";
import { mapWooProduct } from "./map";
import { wooCredentialsSchema } from "./types";

export class WooCommerceAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform = "woocommerce";

  async fetchProducts(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedProduct[]> {
    const parsed = wooCredentialsSchema.safeParse(creds);
    if (!parsed.success) {
      // A clear failed-connection, never a crash — the dispatcher catches this
      // and records status='failed', reason='fetch_error'.
      throw new Error(
        "woocommerce: invalid credentials — need { consumerKey, consumerSecret, storeUrl }",
      );
    }
    const { consumerKey, consumerSecret, storeUrl } = parsed.data;

    const client = new WooRestClient({
      baseUrl: buildBaseUrl(storeUrl),
      authHeader: basicAuthHeader(consumerKey, consumerSecret),
      http: ctx.fetchImpl ?? defaultWooFetch,
    });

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

    // (3)+(4) products (+ variations for variable) → NormalizedProduct[].
    const products = await client.listAllProducts();
    const out: NormalizedProduct[] = [];
    for (const product of products) {
      const type = (product.type ?? "simple").trim().toLowerCase();
      const variations =
        type === "variable" ? await client.listAllVariations(product.id) : null;
      const normalized = mapWooProduct(product, variations, currency, warn);
      if (normalized !== null) out.push(normalized);
    }
    return out;
  }
}
