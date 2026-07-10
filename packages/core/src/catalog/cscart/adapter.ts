/**
 * CsCartAdapter — the concrete CatalogAdapter for §11.2 ("messiest of the
 * three"). It fetches a store's catalog over the CS-Cart admin REST API and
 * returns NormalizedProduct[]; the foundation's syncCatalog dispatcher does the
 * upsert (createProduct/updateProduct) + mark-and-sweep. This adapter never
 * touches the DB and never re-implements the upsert.
 *
 * Flow per fetchProducts:
 *   1. validate the tenant's decrypted credentials (invalid → throw → the
 *      dispatcher marks the connection failed, a clear failed-connection);
 *   2. fetch the store's primary currency once — non-fatal: on failure keep the
 *      connection's last-known currency and log;
 *   3. page through active products, then partition into the TWO variant
 *      mechanisms (§11.2):
 *        - product-variation GROUPS (shared variation_group_id) collapse to one
 *          NormalizedProduct with a variant per member (option_values from the
 *          variation-feature values); a member lacking embedded features is
 *          enriched with a detail fetch;
 *        - a standalone product with options (has_options = Y) whose inventory
 *          COMBINATIONS are non-empty maps each combination → one variant;
 *          everything else is a simple product;
 *   4. every unmapped structure is LOGGED via ctx.logger, never guessed.
 *
 * Credential-gated exactly like OpenAI: no platform creds exist here — each
 * tenant supplies their own admin email + API key. All live HTTP goes through the
 * injectable ctx.fetchImpl, so the whole path is testable against a mock.
 */
import type {
  CatalogAdapter,
  CatalogFetchContext,
  CatalogPlatform,
  NormalizedProduct,
} from "../types";
import {
  basicAuthHeader,
  buildApiBase,
  CsCartRestClient,
  defaultCsCartFetch,
} from "./client";
import {
  mapCombinationProduct,
  mapSimpleProduct,
  mapVariationGroup,
  variationGroupId,
} from "./map";
import { cscartCredentialsSchema, type CsCartProduct } from "./types";

function hasEmbeddedFeatures(product: CsCartProduct): boolean {
  return !!product.product_features && Object.keys(product.product_features).length > 0;
}

export class CsCartAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform = "cscart";

  async fetchProducts(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedProduct[]> {
    const parsed = cscartCredentialsSchema.safeParse(creds);
    if (!parsed.success) {
      throw new Error(
        "cscart: invalid credentials — need { adminEmail, apiKey, storeUrl }",
      );
    }
    const { adminEmail, apiKey, storeUrl } = parsed.data;

    const client = new CsCartRestClient({
      baseUrl: buildApiBase(storeUrl),
      authHeader: basicAuthHeader(adminEmail, apiKey),
      http: ctx.fetchImpl ?? defaultCsCartFetch,
    });

    const log = ctx.logger;
    const warn = (message: string): void =>
      log?.({ event: "sync_skip", platform: "cscart", message });

    // (2) currency — once per sync, non-fatal.
    let currency: string | null = ctx.currency ?? null;
    try {
      const fetched = await client.fetchCurrency();
      if (fetched !== null) {
        currency = fetched;
      } else {
        log?.({ event: "sync_currency_unresolved", platform: "cscart" });
      }
    } catch (err) {
      log?.({
        event: "sync_currency_error",
        platform: "cscart",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // (3) products → partition into variation groups vs. standalone products.
    const products = await client.listAllProducts();
    const groups = new Map<string, CsCartProduct[]>();
    const standalone: CsCartProduct[] = [];
    for (const product of products) {
      const status = String(product.status ?? "").toUpperCase();
      if (status !== "" && status !== "A") continue; // active only
      const gid = variationGroupId(product);
      if (gid !== null) {
        let bucket = groups.get(gid);
        if (!bucket) {
          bucket = [];
          groups.set(gid, bucket);
        }
        bucket.push(product);
      } else {
        standalone.push(product);
      }
    }

    const out: NormalizedProduct[] = [];

    // Variation groups → one product each (enrich members that lack features).
    for (const members of groups.values()) {
      const enriched: CsCartProduct[] = [];
      for (const member of members) {
        if (hasEmbeddedFeatures(member)) {
          enriched.push(member);
        } else {
          const detail = await client.getProduct(String(member.product_id));
          enriched.push(detail ?? member);
        }
      }
      const np = mapVariationGroup(enriched, currency, warn);
      if (np !== null) out.push(np);
    }

    // Standalone products → combination-variable or simple.
    for (const product of standalone) {
      const productId = String(product.product_id);
      if (String(product.has_options ?? "").toUpperCase() === "Y") {
        const combinations = await client.listCombinations(productId);
        if (combinations.length > 0) {
          const options = await client.getProductOptions(productId);
          const np = mapCombinationProduct(product, options, combinations, currency, warn);
          if (np !== null) out.push(np);
          continue;
        }
      }
      const np = mapSimpleProduct(product, currency, warn);
      if (np !== null) out.push(np);
    }

    return out;
  }
}
