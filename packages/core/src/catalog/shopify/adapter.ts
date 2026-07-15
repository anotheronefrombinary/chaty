/**
 * ShopifyAdapter — the concrete CatalogAdapter for §11.2. It fetches a shop's
 * catalog over the Shopify Admin GraphQL API and returns NormalizedProduct[];
 * the foundation's syncCatalog dispatcher does the upsert (createProduct/
 * updateProduct) + mark-and-sweep. This adapter never touches the DB and never
 * re-implements the upsert.
 *
 * Flow per fetchProducts:
 *   1. validate the tenant's decrypted credentials (invalid → throw → the
 *      dispatcher marks the connection failed, a clear failed-connection);
 *   2. fetch the shop currency once (shop.currencyCode) — non-fatal: on failure
 *      keep the connection's last-known currency and log;
 *   3. cursor-page every active product (variants completed via follow-up
 *      queries for large products);
 *   4. map each product per §11.2 (map.ts). Priceless/variant-less rows are
 *      skipped with a structured warning row via ctx.logger.
 *
 * Credential-gated exactly like OpenAI: no platform creds exist here — each
 * tenant supplies their own Admin API access token. All live HTTP goes through
 * the injectable ctx.fetchImpl, so the whole path is testable against a mock.
 */
import type {
  CatalogAdapter,
  CatalogFetchContext,
  CatalogPlatform,
  NormalizedProduct,
} from "../types";
import {
  buildEndpoint,
  defaultShopifyFetch,
  normalizeShopDomain,
  SHOPIFY_API_VERSION,
  ShopifyGraphQLClient,
} from "./client";
import { mapShopifyProduct } from "./map";
import { shopifyCredentialsSchema } from "./types";

export class ShopifyAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform = "shopify";

  async fetchProducts(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedProduct[]> {
    const parsed = shopifyCredentialsSchema.safeParse(creds);
    if (!parsed.success) {
      throw new Error("shopify: invalid credentials — need { shop, accessToken }");
    }
    const { shop, accessToken, apiVersion } = parsed.data;

    const client = new ShopifyGraphQLClient({
      endpoint: buildEndpoint(normalizeShopDomain(shop), apiVersion ?? SHOPIFY_API_VERSION),
      accessToken,
      http: ctx.fetchImpl ?? defaultShopifyFetch,
    });

    const log = ctx.logger;
    const warn = (message: string): void =>
      log?.({ event: "sync_skip", platform: "shopify", message });

    // (2) currency — once per sync, non-fatal. Keep the last-known value on failure
    // so a transient shop-query error never wipes a good currency.
    let currency: string | null = ctx.currency ?? null;
    try {
      const fetched = await client.fetchCurrency();
      if (fetched !== null) {
        currency = fetched;
      } else {
        log?.({ event: "sync_currency_unresolved", platform: "shopify" });
      }
    } catch (err) {
      log?.({
        event: "sync_currency_error",
        platform: "shopify",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // (3) main pages (variants completed inline) — cost-free scalars only.
    const fetched = await client.listAllProducts();

    // (3b) SECONDARY per-product fetch (media/collections/metafields/inventory),
    // bounded concurrency, merged back onto each product by gid before mapping.
    const details = await client.listAllProductDetails(
      fetched.map((f) => f.product.id),
      4,
      warn,
    );
    for (const { product, variants } of fetched) {
      const d = details.get(product.id);
      if (!d) continue;
      product.media = d.media;
      product.collections = d.collections;
      // Repopulate metafields as an edges connection so the mapper reads them uniformly.
      product.metafields = { edges: d.metafields.map((node) => ({ node })) };
      const inventoryById = new Map(d.variantInventory.map((v) => [v.id, v.inventoryItem]));
      for (const variant of variants) {
        const inv = inventoryById.get(variant.id);
        if (inv !== undefined) variant.inventoryItem = inv;
      }
    }

    // (4) map each product per §11.2 (map.ts).
    const out: NormalizedProduct[] = [];
    for (const { product, variants } of fetched) {
      const normalized = mapShopifyProduct(product, variants, currency, warn);
      if (normalized !== null) out.push(normalized);
    }
    return out;
  }
}
