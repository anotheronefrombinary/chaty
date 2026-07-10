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
  ShopifyConnection,
  ShopifyFetchedProduct,
  ShopifyProductNode,
  ShopifyVariantNode,
} from "./types";

/** Pinned Admin API version (verified via context7, 2026-07-11); overridable per-connection. */
export const SHOPIFY_API_VERSION = "2026-01";

/** Conservative page sizes — the nested query cost is ~products×(variants+metafields). */
export const SHOPIFY_PRODUCTS_PAGE = 20;
export const SHOPIFY_VARIANTS_PAGE = 25;
export const SHOPIFY_METAFIELDS_PAGE = 10;

/** Backstops so a misbehaving shop can never spin forever. */
export const MAX_PRODUCT_PAGES = 2000; // up to 40k products at 20/page
export const MAX_VARIANT_PAGES = 200; // up to ~5k variants per product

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

const VARIANT_FIELDS = `
  id
  sku
  title
  price
  compareAtPrice
  inventoryQuantity
  availableForSale
  selectedOptions { name value }
  image { url }`;

const PRODUCTS_QUERY = `
query CatalogProducts($first: Int!, $after: String, $variantsFirst: Int!, $metafieldsFirst: Int!) {
  products(first: $first, after: $after, query: "status:active") {
    edges {
      cursor
      node {
        id
        title
        description
        handle
        productType
        vendor
        status
        onlineStoreUrl
        hasOnlyDefaultVariant
        category { name }
        featuredImage { url }
        options { name optionValues { name } }
        metafields(first: $metafieldsFirst) {
          edges { node { namespace key value type } }
          pageInfo { hasNextPage }
        }
        variants(first: $variantsFirst) {
          edges { node {${VARIANT_FIELDS} } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
    pageInfo { hasNextPage endCursor }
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
  metafieldsPage?: number;
}

/** Pull the variant nodes out of a variants connection (edges → nodes). */
function connectionNodes<T>(conn: ShopifyConnection<T> | undefined): T[] {
  return (conn?.edges ?? []).map((e) => e.node);
}

export class ShopifyGraphQLClient {
  private readonly productsPage: number;
  private readonly variantsPage: number;
  private readonly metafieldsPage: number;

  constructor(private readonly cfg: ShopifyClientConfig) {
    this.productsPage = cfg.productsPage ?? SHOPIFY_PRODUCTS_PAGE;
    this.variantsPage = cfg.variantsPage ?? SHOPIFY_VARIANTS_PAGE;
    this.metafieldsPage = cfg.metafieldsPage ?? SHOPIFY_METAFIELDS_PAGE;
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
      metafieldsFirst: this.metafieldsPage,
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
