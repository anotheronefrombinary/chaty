/**
 * A thin Shopify Admin GraphQL API client (§11.2) over the injectable
 * CatalogFetchLike — no SDK, no direct global-fetch coupling, so every request
 * is mockable in tests and the whole adapter runs without a live store.
 *
 * Auth: the Admin access token in the `X-Shopify-Access-Token` header over HTTPS
 * (the Shopify-required scheme). The token lives only in that header — never in
 * the URL/query and never logged here.
 *
 * Pagination: cursor-based. `products` is a relay ProductConnection — we page
 * with `pageInfo.hasNextPage`/`endCursor` (after: $cursor). Variants are nested
 * `variants(first:N)`; a product with more variants than one page is completed
 * with a follow-up `product(id:){ variants(after:) }` query. Conservative page
 * sizes keep each query under Shopify's per-query cost budget (a `products`×
 * `variants`×`metafields` nesting multiplies cost).
 */
import { normalizeStoreCurrency } from "../normalize";
import type { CatalogFetchLike } from "../types";
import type {
  ShopifyCollectionNode,
  ShopifyConnection,
  ShopifyFetchedProduct,
  ShopifyMediaImageNode,
  ShopifyMetafieldNode,
  ShopifyNodesConnection,
  ShopifyProductDetails,
  ShopifyProductNode,
  ShopifyVariantInventoryNode,
  ShopifyVariantNode,
} from "./types";

/** Pinned Admin API version (verified via context7, 2026-07-11); overridable per-connection. */
export const SHOPIFY_API_VERSION = "2026-01";

/**
 * §3 GraphQL cost budget — NORMATIVE: every query's worst-case requested cost
 * MUST stay ≤ 900 of Shopify's 1000-point single-query cap.
 * Cost model: 2 + first × node-cost per connection, 1 per OBJECT, 0 per scalar.
 * Node costs come from the query's ACTUAL selections (objects cost 1 each):
 *   variant node = 1 (variant) + 1 (selectedOptions) + 1 (image) = 3
 *   product node = 1 (product) + 1 (category) + 1 (featuredImage)
 *                + 1 (options) + 1 (optionValues) = 5
 * The PREVIOUS 20/25/10 nesting therefore cost
 *   2 + 20 × (5 + (2 + 10×1 metafields) + (2 + 25×3 variants)) = 2 + 20×94 = 1882
 * > 1000 — the latent over-cap bug this change fixes by DROPPING nested
 * metafields entirely (they move to the secondary query) and shrinking pages.
 * New main page P=10, V=10: 2 + 10 × (5 + (2 + 10×3)) = 372 ≤ 900. ✓
 */
export const SHOPIFY_PRODUCTS_PAGE = 10;
export const SHOPIFY_VARIANTS_PAGE = 10;
export const SHOPIFY_SECONDARY_PAGE = 20;

// Per-node object costs derived from the query's selections, so the budget test
// genuinely recomputes the query's worst case (NOT a hand-fixed number).
export const SHOPIFY_VARIANT_NODE_COST = 3; // variant + selectedOptions + image — UPDATE when VARIANT_FIELDS gains an object field
export const SHOPIFY_PRODUCT_NODE_COST = 5; // product + category + featuredImage + options + optionValues — UPDATE when PRODUCTS_QUERY gains an object field

export function shopifyWorstCaseQueryCost(products: number, variants: number): number {
  return 2 + products * (SHOPIFY_PRODUCT_NODE_COST + (2 + variants * SHOPIFY_VARIANT_NODE_COST));
}

/** Backstops so a misbehaving shop can never spin forever. */
export const MAX_PRODUCT_PAGES = 2000; // up to 20k products at 10/page
export const MAX_VARIANT_PAGES = 200; // up to ~2k variants per product
/** Per-product secondary-connection page backstop (media/collections/metafields/inventory). */
export const MAX_SECONDARY_PAGES = 10;
/** Hard node cap on metafields/collections per product (warned when hit). */
export const SHOPIFY_DETAIL_NODE_CAP = 100;

/** A Shopify request/shape/GraphQL failure. Its message never contains secrets. */
export class ShopifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShopifyError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a tenant-supplied shop handle/domain to the bare host
 * ("acme" → "acme.myshopify.com", "https://acme.myshopify.com/" →
 * "acme.myshopify.com"). Rejects an empty/malformed value with a clear
 * ShopifyError (→ the dispatcher marks the connection failed, never a crash).
 */
export function normalizeShopDomain(shop: string): string {
  let host = shop.trim().replace(/\/+$/, "");
  host = host.replace(/^https?:\/\//i, "");
  // Drop any path/query the tenant pasted (e.g. "acme.myshopify.com/admin").
  const slash = host.indexOf("/");
  if (slash >= 0) host = host.slice(0, slash);
  host = host.trim().toLowerCase();
  if (host === "") throw new ShopifyError("shopify: shop domain is empty");
  // A bare handle → the canonical myshopify domain.
  if (!host.includes(".")) host = `${host}.myshopify.com`;
  if (!/^[a-z0-9.-]+$/.test(host)) {
    throw new ShopifyError("shopify: shop domain has invalid characters");
  }
  return host;
}

/** The GraphQL endpoint for a shop + API version. */
export function buildEndpoint(shopDomain: string, apiVersion: string): string {
  return `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;
}

// Scalars are cost-free; `barcode`/`inventoryPolicy` are scalar so they add no
// query cost. The only OBJECT fields are selectedOptions + image (→ node cost 3,
// SHOPIFY_VARIANT_NODE_COST). Adding any OBJECT field here MUST bump that constant.
const VARIANT_FIELDS = `
  id
  sku
  title
  price
  compareAtPrice
  barcode
  inventoryPolicy
  inventoryQuantity
  availableForSale
  selectedOptions { name value }
  image { url }`;

// §3: the nested `metafields(...)` connection is GONE — metafields now come from
// the SECONDARY query (PRODUCT_DETAILS_QUERY) so the main page stays under budget.
// `tags`/`handle` are cost-free scalars. OBJECT fields: category + featuredImage +
// options + optionValues (→ product node cost 5, SHOPIFY_PRODUCT_NODE_COST).
const PRODUCTS_QUERY = `
query CatalogProducts($first: Int!, $after: String, $variantsFirst: Int!) {
  products(first: $first, after: $after, query: "status:active") {
    edges {
      cursor
      node {
        id
        title
        description
        handle
        tags
        productType
        vendor
        status
        onlineStoreUrl
        hasOnlyDefaultVariant
        category { name }
        featuredImage { url }
        options { name optionValues { name } }
        variants(first: $variantsFirst) {
          edges { node {${VARIANT_FIELDS} } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

/**
 * §3 SECONDARY query: the per-product connections dropped from the main page to
 * stay under the cost budget. Media is a GraphQL INTERFACE — `image` MUST be
 * selected via the inline `... on MediaImage` fragment (the bare form does not
 * validate; non-image media nodes come back empty and are skipped). Each of the
 * four connections pages independently via its own `after` cursor.
 */
const PRODUCT_DETAILS_QUERY = `
query CatalogProductDetails($id: ID!, $first: Int!, $mediaAfter: String, $collectionsAfter: String, $metafieldsAfter: String, $variantsAfter: String) {
  product(id: $id) {
    media(first: $first, after: $mediaAfter) {
      nodes { ... on MediaImage { image { url altText } } }
      pageInfo { hasNextPage endCursor }
    }
    collections(first: $first, after: $collectionsAfter) {
      nodes { id title }
      pageInfo { hasNextPage endCursor }
    }
    metafields(first: $first, after: $metafieldsAfter) {
      nodes { namespace key value type }
      pageInfo { hasNextPage endCursor }
    }
    variants(first: $first, after: $variantsAfter) {
      nodes { id inventoryItem { tracked measurement { weight { unit value } } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const VARIANTS_QUERY = `
query CatalogProductVariants($id: ID!, $first: Int!, $after: String) {
  product(id: $id) {
    variants(first: $first, after: $after) {
      edges { node {${VARIANT_FIELDS} } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const CURRENCY_QUERY = `query CatalogShopCurrency { shop { currencyCode } }`;

export interface ShopifyClientConfig {
  /** `https://host/admin/api/<version>/graphql.json` (from buildEndpoint). */
  endpoint: string;
  /** Admin API access token (X-Shopify-Access-Token). */
  accessToken: string;
  /** Injectable HTTP (adapter passes ctx.fetchImpl or a global-fetch wrapper). */
  http: CatalogFetchLike;
  productsPage?: number;
  variantsPage?: number;
  secondaryPage?: number;
}

/** Pull the variant nodes out of a variants connection (edges → nodes). */
function connectionNodes<T>(conn: ShopifyConnection<T> | undefined): T[] {
  return (conn?.edges ?? []).map((e) => e.node);
}

/** Pull nodes out of a `nodes`-style connection (the secondary query uses nodes, not edges). */
function connNodes<T>(conn: ShopifyNodesConnection<T> | undefined): T[] {
  return conn?.nodes ?? [];
}

/** The raw shape of one PRODUCT_DETAILS_QUERY response (four independent connections). */
interface ProductDetailsResponse {
  product?: {
    media?: ShopifyNodesConnection<ShopifyMediaImageNode>;
    collections?: ShopifyNodesConnection<ShopifyCollectionNode>;
    metafields?: ShopifyNodesConnection<ShopifyMetafieldNode>;
    variants?: ShopifyNodesConnection<ShopifyVariantInventoryNode>;
  } | null;
}

export class ShopifyGraphQLClient {
  private readonly productsPage: number;
  private readonly variantsPage: number;
  private readonly secondaryPage: number;

  constructor(private readonly cfg: ShopifyClientConfig) {
    this.productsPage = cfg.productsPage ?? SHOPIFY_PRODUCTS_PAGE;
    this.variantsPage = cfg.variantsPage ?? SHOPIFY_VARIANTS_PAGE;
    this.secondaryPage = cfg.secondaryPage ?? SHOPIFY_SECONDARY_PAGE;
  }

  /** One GraphQL POST. Throws ShopifyError on a transport, HTTP, or GraphQL error. */
  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    let res: Awaited<ReturnType<CatalogFetchLike>>;
    try {
      res = await this.cfg.http(this.cfg.endpoint, {
        method: "POST",
        headers: shopifyAuthHeaders(this.cfg.accessToken),
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      throw new ShopifyError(
        `shopify GraphQL request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      // Status only — a 401/403/429 body can echo request context; never surface it.
      throw new ShopifyError(`shopify GraphQL → HTTP ${res.status}`);
    }
    const body = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new ShopifyError("shopify GraphQL: response was not valid JSON");
    }
    if (!isObject(parsed)) {
      throw new ShopifyError("shopify GraphQL: unexpected response shape");
    }
    const data = parsed["data"];
    // GraphQL returns HTTP 200 with an `errors` array on failure (incl. THROTTLED,
    // ACCESS_DENIED). Surface the first error's code/message (no secrets in these).
    if (data === undefined || data === null) {
      const errors = parsed["errors"];
      if (Array.isArray(errors) && errors.length > 0 && isObject(errors[0])) {
        const first = errors[0] as Record<string, unknown>;
        const code = isObject(first["extensions"]) ? first["extensions"]["code"] : undefined;
        const msg = typeof first["message"] === "string" ? first["message"] : "unknown error";
        throw new ShopifyError(`shopify GraphQL error${code ? ` [${String(code)}]` : ""}: ${msg}`);
      }
      throw new ShopifyError("shopify GraphQL: response had no data");
    }
    return data as T;
  }

  /** The shop's primary currency (Shop.currencyCode), or null when unreadable (§11.2 — never guesses USD). */
  async fetchCurrency(): Promise<string | null> {
    const data = await this.graphql<{ shop?: { currencyCode?: string } }>(CURRENCY_QUERY, {});
    return normalizeStoreCurrency(data.shop?.currencyCode);
  }

  /** One page of active products (each node carries its first page of variants). */
  async listProductsPage(after: string | null): Promise<{
    nodes: ShopifyProductNode[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  }> {
    const data = await this.graphql<{
      products?: ShopifyConnection<ShopifyProductNode>;
    }>(PRODUCTS_QUERY, {
      first: this.productsPage,
      after,
      variantsFirst: this.variantsPage,
    });
    const conn = data.products;
    return {
      nodes: connectionNodes(conn),
      pageInfo: {
        hasNextPage: conn?.pageInfo?.hasNextPage === true,
        endCursor: conn?.pageInfo?.endCursor ?? null,
      },
    };
  }

  /** Remaining variants of one product beyond the first inlined page (cursor continuation). */
  async listRemainingVariants(productId: string, afterCursor: string): Promise<ShopifyVariantNode[]> {
    const out: ShopifyVariantNode[] = [];
    let after: string | null = afterCursor;
    for (let page = 0; page < MAX_VARIANT_PAGES; page++) {
      const data: { product?: { variants?: ShopifyConnection<ShopifyVariantNode> } | null } =
        await this.graphql<{ product?: { variants?: ShopifyConnection<ShopifyVariantNode> } | null }>(
          VARIANTS_QUERY,
          { id: productId, first: this.variantsPage, after },
        );
      const conn = data.product?.variants;
      out.push(...connectionNodes(conn));
      if (conn?.pageInfo?.hasNextPage !== true || !conn.pageInfo.endCursor) break;
      after = conn.pageInfo.endCursor;
    }
    return out;
  }

  /**
   * Every active product with its variant edges fully paginated. The common case
   * is one query per products-page; a product with >variantsPage variants gets
   * follow-up variant queries.
   */
  async listAllProducts(): Promise<ShopifyFetchedProduct[]> {
    const out: ShopifyFetchedProduct[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PRODUCT_PAGES; page++) {
      const { nodes, pageInfo } = await this.listProductsPage(after);
      for (const product of nodes) {
        const variants = connectionNodes(product.variants);
        const vPage = product.variants?.pageInfo;
        if (vPage?.hasNextPage === true && vPage.endCursor) {
          variants.push(...(await this.listRemainingVariants(product.id, vPage.endCursor)));
        }
        out.push({ product, variants });
      }
      if (!pageInfo.hasNextPage || !pageInfo.endCursor) break;
      after = pageInfo.endCursor;
    }
    return out;
  }

  /**
   * The §3 SECONDARY per-product fetch: media, collections, metafields, and
   * variant inventoryItem — each connection paged INDEPENDENTLY to exhaustion via
   * its own `after` cursor, capped by MAX_SECONDARY_PAGES. metafields/collections
   * additionally cap at SHOPIFY_DETAIL_NODE_CAP nodes with a per-product warning.
   */
  async fetchProductDetails(
    productId: string,
    warn?: (message: string) => void,
  ): Promise<ShopifyProductDetails> {
    const media: ShopifyMediaImageNode[] = [];
    const collections: ShopifyCollectionNode[] = [];
    const metafields: ShopifyMetafieldNode[] = [];
    const variantInventory: ShopifyVariantInventoryNode[] = [];
    let mediaAfter: string | null = null;
    let collectionsAfter: string | null = null;
    let metafieldsAfter: string | null = null;
    let variantsAfter: string | null = null;
    let mediaMore = true;
    let collectionsMore = true;
    let metafieldsMore = true;
    let variantsMore = true;
    let collectionsCapped = false;
    let metafieldsCapped = false;

    for (
      let page = 0;
      page < MAX_SECONDARY_PAGES && (mediaMore || collectionsMore || metafieldsMore || variantsMore);
      page++
    ) {
      const data: ProductDetailsResponse = await this.graphql<ProductDetailsResponse>(
        PRODUCT_DETAILS_QUERY,
        {
          id: productId,
          first: this.secondaryPage,
          mediaAfter,
          collectionsAfter,
          metafieldsAfter,
          variantsAfter,
        },
      );
      const p = data.product;
      if (!p) break;

      if (mediaMore) {
        const conn = p.media;
        media.push(...connNodes(conn));
        if (conn?.pageInfo?.hasNextPage === true && conn.pageInfo.endCursor) {
          mediaAfter = conn.pageInfo.endCursor;
        } else {
          mediaMore = false;
        }
      }
      if (collectionsMore) {
        const conn = p.collections;
        collections.push(...connNodes(conn));
        if (collections.length >= SHOPIFY_DETAIL_NODE_CAP) {
          collections.length = SHOPIFY_DETAIL_NODE_CAP;
          collectionsMore = false;
          collectionsCapped = true;
        } else if (conn?.pageInfo?.hasNextPage === true && conn.pageInfo.endCursor) {
          collectionsAfter = conn.pageInfo.endCursor;
        } else {
          collectionsMore = false;
        }
      }
      if (metafieldsMore) {
        const conn = p.metafields;
        metafields.push(...connNodes(conn));
        if (metafields.length >= SHOPIFY_DETAIL_NODE_CAP) {
          metafields.length = SHOPIFY_DETAIL_NODE_CAP;
          metafieldsMore = false;
          metafieldsCapped = true;
        } else if (conn?.pageInfo?.hasNextPage === true && conn.pageInfo.endCursor) {
          metafieldsAfter = conn.pageInfo.endCursor;
        } else {
          metafieldsMore = false;
        }
      }
      if (variantsMore) {
        const conn = p.variants;
        variantInventory.push(...connNodes(conn));
        if (conn?.pageInfo?.hasNextPage === true && conn.pageInfo.endCursor) {
          variantsAfter = conn.pageInfo.endCursor;
        } else {
          variantsMore = false;
        }
      }
    }

    const id = productId.split("/").pop() ?? productId;
    if (collectionsCapped) {
      warn?.(`product ${id}: collections capped at ${SHOPIFY_DETAIL_NODE_CAP}`);
    }
    if (metafieldsCapped) {
      warn?.(`product ${id}: metafields capped at ${SHOPIFY_DETAIL_NODE_CAP}`);
    }
    return { media, collections, metafields, variantInventory };
  }

  /**
   * Fetch the secondary details for many products with bounded concurrency,
   * keyed by product gid for the adapter's merge pass.
   */
  async listAllProductDetails(
    ids: string[],
    concurrency = 4,
    warn?: (message: string) => void,
  ): Promise<Map<string, ShopifyProductDetails>> {
    const out = new Map<string, ShopifyProductDetails>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < ids.length) {
        const id = ids[next++]!;
        out.set(id, await this.fetchProductDetails(id, warn));
      }
    };
    const lanes = Math.max(1, Math.min(concurrency, ids.length));
    await Promise.all(Array.from({ length: lanes }, () => worker()));
    return out;
  }
}

/** HTTP Basic-style not used here; this is the header set adapters build for the token. */
export function shopifyAuthHeaders(accessToken: string): Record<string, string> {
  return {
    "X-Shopify-Access-Token": accessToken,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/**
 * Default CatalogFetchLike over Node's global fetch — used only at runtime when
 * the dispatcher injects no fetchImpl. Tests always inject a mock, so this is
 * never exercised under test.
 */
export const defaultShopifyFetch: CatalogFetchLike = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
    json: () => res.json(),
  };
};
