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
 *
 * §3 request-count budget (documented, NORMATIVE): the /products LIST rows do not
 * carry qty-discount tiers, full category ids, or shipping params — v1.3 performs
 * ONE detail GET (/products/{id}) per listed product plus the list pages:
 * ≈ N + N/100 requests per run (a 10k-product store ≈ 10k detail GETs), executed
 * at concurrency 4 through the existing retry/backoff client. Acceptable at
 * nightly + manual-trigger cadence.
 *
 * PROMOTIONS: the CS-Cart promotions endpoint is NOT synced in v1.3 (manual
 * promotions only) — a store's cart/catalog promotions are not represented here.
 *
 * UNITS: CS-Cart's REST API exposes no reliable store-units endpoint, so weight/
 * dimension units are read from credential-level config (weightUnit/dimensionUnit)
 * and default to metric (kg/cm) with a sync warning when absent — never a crash.
 */
import type {
  CatalogAdapter,
  CatalogFetchContext,
  CatalogPlatform,
  NormalizedCategoryNode,
  NormalizedProduct,
} from "../types";
import {
  basicAuthHeader,
  buildApiBase,
  CsCartRestClient,
  defaultCsCartFetch,
} from "./client";
import {
  type CsCartMapContext,
  mapCombinationProduct,
  mapSimpleProduct,
  mapVariationGroup,
  variationGroupId,
} from "./map";
import {
  cscartCredentialsSchema,
  type CsCartCategory,
  type CsCartProduct,
} from "./types";

export class CsCartAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform = "cscart";

  /** Build a client from decrypted creds (shared by fetchProducts + fetchCategories). */
  private client(creds: Record<string, unknown>, ctx: CatalogFetchContext): CsCartRestClient {
    const parsed = cscartCredentialsSchema.safeParse(creds);
    if (!parsed.success) {
      throw new Error(
        "cscart: invalid credentials — need { adminEmail, apiKey, storeUrl }",
      );
    }
    const { adminEmail, apiKey, storeUrl } = parsed.data;
    return new CsCartRestClient({
      baseUrl: buildApiBase(storeUrl),
      authHeader: basicAuthHeader(adminEmail, apiKey),
      http: ctx.fetchImpl ?? defaultCsCartFetch,
    });
  }

  /**
   * §3 category tree from `GET /categories`. `parent_id` 0/absent → root (no
   * parentExternalId); the dispatcher upserts the tree and resolves ancestry.
   */
  async fetchCategories(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedCategoryNode[]> {
    const client = this.client(creds, ctx);
    const out: NormalizedCategoryNode[] = [];
    for (const c of await client.listCategories()) {
      const name = c.category?.trim();
      const id = String(c.category_id ?? "").trim();
      if (!name || id === "" || id === "0") continue;
      const parent = String(c.parent_id ?? "").trim();
      out.push({
        externalId: id,
        name,
        ...(parent !== "" && parent !== "0" ? { parentExternalId: parent } : {}),
      });
    }
    return out;
  }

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
    const client = this.client(creds, ctx);

    const log = ctx.logger;
    const warn = (message: string): void =>
      log?.({ event: "sync_skip", platform: "cscart", message });

    // (1) measurement units — credential-level; default metric with a warning.
    const weightUnit = parsed.data.weightUnit?.trim() || "kg";
    const dimensionUnit = parsed.data.dimensionUnit?.trim() || "cm";
    if (!parsed.data.weightUnit || !parsed.data.dimensionUnit) {
      log?.({ event: "sync_units_default", platform: "cscart", weightUnit, dimensionUnit });
    }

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

    // (3) category tree — once per sync, non-fatal; feeds category-path resolution.
    const categoryById = new Map<string, CsCartCategory>();
    try {
      for (const c of await client.listCategories()) {
        const id = String(c.category_id ?? "").trim();
        if (id !== "") categoryById.set(id, c);
      }
    } catch (err) {
      log?.({
        event: "sync_categories_error",
        platform: "cscart",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const mapCtx: CsCartMapContext = { categoryById, weightUnit, dimensionUnit };

    // (4) list every active product, then ONE detail GET each (the §3 budget) so
    // tiers/shipping/category-ids are present. The detail row supersedes the list
    // row; a failed detail falls back to the list row with a warning.
    const listed = await client.listAllProducts();
    const detailById = await client.getProductsDetailBatch(
      listed.map((p) => String(p.product_id)),
      4,
    );
    const products: CsCartProduct[] = listed.map((row) => {
      const detail = detailById.get(String(row.product_id));
      if (!detail) {
        warn(`product ${String(row.product_id)}: detail fetch failed — using list row`);
        return row;
      }
      return detail;
    });

    // Partition into variation groups vs. standalone products.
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

    // Variation groups → one product each (members already detail-enriched above).
    for (const members of groups.values()) {
      const np = mapVariationGroup(members, currency, warn, mapCtx);
      if (np !== null) out.push(np);
    }

    // Standalone products → combination-variable or simple.
    for (const product of standalone) {
      const productId = String(product.product_id);
      if (String(product.has_options ?? "").toUpperCase() === "Y") {
        const combinations = await client.listCombinations(productId);
        if (combinations.length > 0) {
          const options = await client.getProductOptions(productId);
          const np = mapCombinationProduct(product, options, combinations, currency, warn, mapCtx);
          if (np !== null) out.push(np);
          continue;
        }
      }
      const np = mapSimpleProduct(product, currency, warn, mapCtx);
      if (np !== null) out.push(np);
    }

    return out;
  }
}
