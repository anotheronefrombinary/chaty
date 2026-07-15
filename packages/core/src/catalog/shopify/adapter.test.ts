/**
 * ShopifyAdapter + ShopifyGraphQLClient tests (§11.2) — the whole live-HTTP path
 * exercised against a MOCK CatalogFetchLike (no shop, no token). Asserts
 * variant/compareAt/currency mapping, cursor pagination (products + nested
 * variant continuation), the token header, credential gating, GraphQL-error
 * handling, and registration.
 */
import { describe, expect, it } from "vitest";
import { CatalogAdapterRegistry, catalogAdapterRegistry } from "../registry";
import type { CatalogFetchContext, CatalogFetchLike, CatalogSyncLogRecord } from "../types";
import { ShopifyAdapter } from "./adapter";
import {
  buildEndpoint,
  normalizeShopDomain,
  SHOPIFY_PRODUCTS_PAGE,
  SHOPIFY_SECONDARY_PAGE,
  SHOPIFY_VARIANTS_PAGE,
  ShopifyError,
  ShopifyGraphQLClient,
  shopifyWorstCaseQueryCost,
} from "./client";
import { registerShopifyAdapter, shopifyAdapter } from "./index";
import type {
  ShopifyCollectionNode,
  ShopifyMediaImageNode,
  ShopifyMetafieldNode,
  ShopifyProductNode,
  ShopifyVariantInventoryNode,
  ShopifyVariantNode,
} from "./types";

const CREDS = { shop: "acme", accessToken: "shpat_test" };

interface ProductPage {
  after: string | null;
  nodes: ShopifyProductNode[];
  endCursor: string | null;
  hasNextPage: boolean;
}
interface VariantPage {
  after: string;
  nodes: ShopifyVariantNode[];
  endCursor: string | null;
  hasNextPage: boolean;
}
/** One paged secondary connection (media/collections/metafields/variants). */
interface DetailPage<T> {
  after: string | null;
  nodes: T[];
  endCursor: string | null;
  hasNextPage: boolean;
}
interface DetailRoute {
  media?: DetailPage<ShopifyMediaImageNode>[];
  collections?: DetailPage<ShopifyCollectionNode>[];
  metafields?: DetailPage<ShopifyMetafieldNode>[];
  variants?: DetailPage<ShopifyVariantInventoryNode>[];
}
interface Routes {
  currency?: string;
  currencyStatus?: number;
  currencyGraphqlError?: boolean;
  productPages?: ProductPage[];
  variantContinuations?: Record<string, VariantPage[]>;
  /** keyed by product gid → the four secondary connections' pages. */
  productDetails?: Record<string, DetailRoute>;
}
interface Call {
  url: string;
  headers: Record<string, string>;
  op: string;
  query: string;
  variables: Record<string, unknown>;
}

function makeHttp(routes: Routes, calls: Call[] = []): CatalogFetchLike {
  return async (url, init) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      variables?: Record<string, unknown>;
    };
    const query = parsed.query ?? "";
    const variables = parsed.variables ?? {};
    const op = query.includes("CatalogShopCurrency")
      ? "currency"
      : query.includes("CatalogProductVariants")
        ? "variants"
        : query.includes("CatalogProductDetails")
          ? "details"
          : "products";
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, op, query, variables });
    const reply = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });

    if (op === "details") {
      const id = String(variables["id"]);
      const det = routes.productDetails?.[id];
      const conn = <T>(pages: DetailPage<T>[] | undefined, afterVar: string) => {
        const after = (variables[afterVar] ?? null) as string | null;
        const page = (pages ?? []).find((p) => p.after === after);
        return {
          nodes: page?.nodes ?? [],
          pageInfo: { hasNextPage: page?.hasNextPage ?? false, endCursor: page?.endCursor ?? null },
        };
      };
      return reply({
        data: {
          product: {
            media: conn(det?.media, "mediaAfter"),
            collections: conn(det?.collections, "collectionsAfter"),
            metafields: conn(det?.metafields, "metafieldsAfter"),
            variants: conn(det?.variants, "variantsAfter"),
          },
        },
      });
    }

    if (op === "currency") {
      if (routes.currencyStatus && routes.currencyStatus >= 400) return reply(null, routes.currencyStatus);
      if (routes.currencyGraphqlError) {
        return reply({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] });
      }
      return reply({ data: { shop: { currencyCode: routes.currency ?? null } } });
    }
    if (op === "variants") {
      const id = String(variables["id"]);
      const after = String(variables["after"]);
      const page = (routes.variantContinuations?.[id] ?? []).find((p) => p.after === after);
      return reply({
        data: {
          product: {
            variants: {
              edges: (page?.nodes ?? []).map((node) => ({ node })),
              pageInfo: { hasNextPage: page?.hasNextPage ?? false, endCursor: page?.endCursor ?? null },
            },
          },
        },
      });
    }
    const after = (variables["after"] ?? null) as string | null;
    const page = (routes.productPages ?? []).find((p) => p.after === after);
    return reply({
      data: {
        products: {
          edges: (page?.nodes ?? []).map((node) => ({ node })),
          pageInfo: { hasNextPage: page?.hasNextPage ?? false, endCursor: page?.endCursor ?? null },
        },
      },
    });
  };
}

function ctx(fetchImpl: CatalogFetchLike, overrides: Partial<CatalogFetchContext> = {}): CatalogFetchContext {
  return {
    connection: { id: "c1", tenantId: "t1", platform: "shopify", currency: null, status: "active", credentials: {} },
    currency: null,
    fetchImpl,
    logger: () => {},
    ...overrides,
  };
}

function variantsConn(nodes: ShopifyVariantNode[], hasNextPage = false, endCursor: string | null = null) {
  return { edges: nodes.map((node) => ({ node })), pageInfo: { hasNextPage, endCursor } };
}

const MUG: ShopifyProductNode = {
  id: "gid://shopify/Product/10",
  title: "Ceramic Mug",
  description: "Nice mug",
  productType: "Mugs",
  vendor: "Acme",
  status: "ACTIVE",
  hasOnlyDefaultVariant: true,
  category: { name: "Drinkware" },
  metafields: { edges: [], pageInfo: { hasNextPage: false } },
  variants: variantsConn([
    {
      id: "gid://shopify/ProductVariant/100",
      sku: "MUG",
      price: "9.99",
      compareAtPrice: null,
      inventoryQuantity: 5,
      availableForSale: true,
      selectedOptions: [{ name: "Title", value: "Default Title" }],
    },
  ]),
};

const TEE: ShopifyProductNode = {
  id: "gid://shopify/Product/22",
  title: "Tee",
  status: "ACTIVE",
  hasOnlyDefaultVariant: false,
  options: [{ name: "Size", optionValues: [{ name: "S" }, { name: "M" }] }],
  metafields: { edges: [], pageInfo: { hasNextPage: false } },
  variants: variantsConn([
    { id: "gid://shopify/ProductVariant/101", sku: "TEE-S", price: "20.00", inventoryQuantity: 4, availableForSale: true, selectedOptions: [{ name: "Size", value: "S" }] },
    { id: "gid://shopify/ProductVariant/102", sku: "TEE-M", price: "19.99", compareAtPrice: "25.00", inventoryQuantity: 0, availableForSale: false, selectedOptions: [{ name: "Size", value: "M" }] },
  ]),
};

describe("ShopifyAdapter.fetchProducts", () => {
  it("maps currency, a simple product, and a variable product with compareAt", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      { currency: "GEL", productPages: [{ after: null, nodes: [MUG, TEE], endCursor: null, hasNextPage: false }] },
      calls,
    );
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http));

    expect(out.map((p) => p.externalId)).toEqual(["10", "22"]);
    expect(out.every((p) => p.currency === "GEL")).toBe(true);

    const mug = out[0]!;
    expect(mug.productType).toBe("simple");
    expect(mug.category).toBe("Drinkware");
    expect(mug.variants[0]).toMatchObject({ optionValues: {}, price: "9.99", stockStatus: "in_stock", stockQty: 5 });

    const tee = out[1]!;
    expect(tee.productType).toBe("variable");
    expect(tee.options).toEqual([{ name: "Size", values: ["S", "M"] }]);
    expect(tee.variants[1]).toMatchObject({ optionValues: { Size: "M" }, price: "19.99", compareAtPrice: "25.00" });

    // token only in the header; endpoint is the graphql.json for the shop.
    const productsCall = calls.find((c) => c.op === "products")!;
    expect(productsCall.headers["X-Shopify-Access-Token"]).toBe("shpat_test");
    expect(productsCall.url).toBe(buildEndpoint("acme.myshopify.com", "2026-01"));
  });

  it("cursor-pages across multiple product pages", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      {
        currency: "USD",
        productPages: [
          { after: null, nodes: [MUG], endCursor: "P0", hasNextPage: true },
          { after: "P0", nodes: [TEE], endCursor: "P1", hasNextPage: false },
        ],
      },
      calls,
    );
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http));
    expect(out.map((p) => p.externalId)).toEqual(["10", "22"]);
    expect(calls.filter((c) => c.op === "products").length).toBe(2);
  });

  it("completes a product whose variants span multiple pages (nested cursor)", async () => {
    const calls: Call[] = [];
    const bigProduct: ShopifyProductNode = {
      ...TEE,
      id: "gid://shopify/Product/33",
      variants: variantsConn(
        [{ id: "gid://shopify/ProductVariant/201", sku: "A", price: "5.00", availableForSale: true, selectedOptions: [{ name: "Size", value: "S" }] }],
        true,
        "VC0",
      ),
    };
    const http = makeHttp(
      {
        currency: "USD",
        productPages: [{ after: null, nodes: [bigProduct], endCursor: null, hasNextPage: false }],
        variantContinuations: {
          "gid://shopify/Product/33": [
            {
              after: "VC0",
              nodes: [{ id: "gid://shopify/ProductVariant/202", sku: "B", price: "6.00", availableForSale: true, selectedOptions: [{ name: "Size", value: "M" }] }],
              endCursor: "VC1",
              hasNextPage: false,
            },
          ],
        },
      },
      calls,
    );
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http));
    expect(out).toHaveLength(1);
    expect(out[0]!.variants.map((v) => v.externalId)).toEqual(["201", "202"]);
    expect(calls.some((c) => c.op === "variants")).toBe(true);
  });

  it("keeps the last-known currency when the shop query fails (non-fatal)", async () => {
    const logs: CatalogSyncLogRecord[] = [];
    const http = makeHttp({ currencyStatus: 500, productPages: [{ after: null, nodes: [MUG], endCursor: null, hasNextPage: false }] });
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http, { currency: "USD", logger: (r) => logs.push(r) }));
    expect(out).toHaveLength(1);
    expect(out[0]!.currency).toBe("USD");
    expect(logs.some((l) => l.event === "sync_currency_error")).toBe(true);
  });

  it("throws a clear error on invalid credentials (a failed-connection, not a crash)", async () => {
    await expect(new ShopifyAdapter().fetchProducts({}, ctx(makeHttp({})))).rejects.toThrow(/invalid credentials/);
    await expect(new ShopifyAdapter().fetchProducts({ shop: "acme" }, ctx(makeHttp({})))).rejects.toThrow(/invalid credentials/);
  });

  it("returns [] for a shop with no active products", async () => {
    const out = await new ShopifyAdapter().fetchProducts(
      CREDS,
      ctx(makeHttp({ currency: "USD", productPages: [{ after: null, nodes: [], endCursor: null, hasNextPage: false }] })),
    );
    expect(out).toEqual([]);
  });
});

describe("§3 GraphQL cost budget", () => {
  it("§3 budget: worst-case main-page cost recomputed from the node-cost constants stays ≤ 900", () => {
    expect(
      shopifyWorstCaseQueryCost(SHOPIFY_PRODUCTS_PAGE, SHOPIFY_VARIANTS_PAGE),
    ).toBeLessThanOrEqual(900); // 372 with 10/10
    // Secondary query worst case, recomputed from SHOPIFY_SECONDARY_PAGE:
    //   media nodes cost 2 (MediaImage + image), collections 1, metafields 1,
    //   inventoryItem variant chain 4 (variant + inventoryItem + measurement + weight).
    const secondary =
      1 + // product object
      (2 + SHOPIFY_SECONDARY_PAGE * 2) + // media
      (2 + SHOPIFY_SECONDARY_PAGE) + // collections
      (2 + SHOPIFY_SECONDARY_PAGE) + // metafields
      (2 + SHOPIFY_SECONDARY_PAGE * 4); // variants inventoryItem chain
    expect(secondary).toBeLessThanOrEqual(900); // 169 with page 20
  });
});

const DETAIL_PRODUCT: ShopifyProductNode = {
  id: "gid://shopify/Product/50",
  title: "Detailed",
  status: "ACTIVE",
  hasOnlyDefaultVariant: true,
  variants: variantsConn([
    {
      id: "gid://shopify/ProductVariant/500",
      price: "5.00",
      availableForSale: true,
      barcode: "BC1",
      inventoryPolicy: "CONTINUE",
      selectedOptions: [],
    },
  ]),
};

describe("§3 secondary per-product query", () => {
  it("main page query drops nested metafields and adds barcode + inventoryPolicy", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      { currency: "USD", productPages: [{ after: null, nodes: [DETAIL_PRODUCT], endCursor: null, hasNextPage: false }] },
      calls,
    );
    await new ShopifyAdapter().fetchProducts(CREDS, ctx(http));
    const productsCall = calls.find((c) => c.op === "products")!;
    expect(productsCall.query).not.toContain("metafields(");
    expect(productsCall.query).toContain("barcode");
    expect(productsCall.query).toContain("inventoryPolicy");
  });

  it("threads media/metafields secondary cursors to exhaustion and merges all nodes", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      {
        currency: "USD",
        productPages: [{ after: null, nodes: [DETAIL_PRODUCT], endCursor: null, hasNextPage: false }],
        productDetails: {
          "gid://shopify/Product/50": {
            media: [
              { after: null, nodes: [{ image: { url: "https://cdn/m1.jpg", altText: "one" } }], endCursor: "M0", hasNextPage: true },
              { after: "M0", nodes: [{ image: { url: "https://cdn/m2.jpg" } }], endCursor: "M1", hasNextPage: false },
            ],
            metafields: [
              { after: null, nodes: [{ namespace: "custom", key: "a", value: "1", type: "single_line_text_field" }], endCursor: "MF0", hasNextPage: true },
              { after: "MF0", nodes: [{ namespace: "custom", key: "b", value: "2", type: "single_line_text_field" }], endCursor: null, hasNextPage: false },
            ],
          },
        },
      },
      calls,
    );
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http));
    const p = out[0]!;
    expect(p.images?.map((i) => i.url)).toEqual(["https://cdn/m1.jpg", "https://cdn/m2.jpg"]);
    expect(p.images?.[0]).toMatchObject({ position: 0, alt: "one" });
    expect(p.attributes).toEqual({ a: "1", b: "2" });
    // barcode + inventoryPolicy come off the MAIN page variant node.
    expect(p.variants[0]).toMatchObject({ barcode: "BC1", backorderPolicy: "allow" });

    const details = calls.filter((c) => c.op === "details");
    expect(details.length).toBe(2);
    expect(details[1]!.variables["mediaAfter"]).toBe("M0");
    expect(details[1]!.variables["metafieldsAfter"]).toBe("MF0");
  });

  it("caps metafields at 100 nodes with a per-product warning", async () => {
    const logs: CatalogSyncLogRecord[] = [];
    const pages = Array.from({ length: 6 }, (_, i) => ({
      after: i === 0 ? null : `C${i - 1}`,
      nodes: Array.from({ length: 20 }, (__, j) => ({
        namespace: "custom",
        key: `k${i}_${j}`,
        value: "v",
        type: "single_line_text_field",
      })),
      endCursor: `C${i}`,
      hasNextPage: true,
    }));
    const http = makeHttp({
      currency: "USD",
      productPages: [{ after: null, nodes: [{ ...DETAIL_PRODUCT, id: "gid://shopify/Product/60" }], endCursor: null, hasNextPage: false }],
      productDetails: { "gid://shopify/Product/60": { metafields: pages } },
    });
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http, { logger: (r) => logs.push(r) }));
    expect(Object.keys(out[0]!.attributes ?? {}).length).toBe(100);
    expect(logs.some((l) => String(l["message"]).includes("capped"))).toBe(true);
  });

  it("maps flat collections → categories and variant weight from inventoryItem", async () => {
    const http = makeHttp({
      currency: "USD",
      productPages: [{ after: null, nodes: [DETAIL_PRODUCT], endCursor: null, hasNextPage: false }],
      productDetails: {
        "gid://shopify/Product/50": {
          collections: [
            { after: null, nodes: [{ id: "gid://shopify/Collection/7", title: "Sale" }], endCursor: null, hasNextPage: false },
          ],
          variants: [
            {
              after: null,
              nodes: [{ id: "gid://shopify/ProductVariant/500", inventoryItem: { tracked: true, measurement: { weight: { unit: "KILOGRAMS", value: 1.5 } } } }],
              endCursor: null,
              hasNextPage: false,
            },
          ],
        },
      },
    });
    const out = await new ShopifyAdapter().fetchProducts(CREDS, ctx(http));
    const p = out[0]!;
    expect(p.categories).toEqual([{ name: "Sale", externalId: "7" }]);
    expect(p.variants[0]!.weightG).toBe(1500);
  });
});

describe("ShopifyGraphQLClient errors", () => {
  const endpoint = buildEndpoint("acme.myshopify.com", "2026-01");

  it("surfaces a GraphQL error code as a ShopifyError", async () => {
    const client = new ShopifyGraphQLClient({ endpoint, accessToken: "t", http: makeHttp({ currencyGraphqlError: true }) });
    await expect(client.fetchCurrency()).rejects.toThrow(/THROTTLED/);
  });

  it("throws a ShopifyError on a non-2xx HTTP status", async () => {
    const http: CatalogFetchLike = async () => ({ ok: false, status: 401, text: async () => "unauthorized" });
    const client = new ShopifyGraphQLClient({ endpoint, accessToken: "t", http });
    await expect(client.fetchCurrency()).rejects.toBeInstanceOf(ShopifyError);
  });
});

describe("normalizeShopDomain / buildEndpoint", () => {
  it("normalizes a handle or messy URL to the bare myshopify host", () => {
    expect(normalizeShopDomain("acme")).toBe("acme.myshopify.com");
    expect(normalizeShopDomain("https://acme.myshopify.com/")).toBe("acme.myshopify.com");
    expect(normalizeShopDomain("acme.myshopify.com/admin")).toBe("acme.myshopify.com");
    expect(normalizeShopDomain("SHOP.example.com")).toBe("shop.example.com");
  });
  it("rejects an empty or invalid domain", () => {
    expect(() => normalizeShopDomain("   ")).toThrow(ShopifyError);
    expect(() => normalizeShopDomain("bad host!")).toThrow(ShopifyError);
  });
  it("builds the versioned graphql endpoint", () => {
    expect(buildEndpoint("acme.myshopify.com", "2026-01")).toBe(
      "https://acme.myshopify.com/admin/api/2026-01/graphql.json",
    );
  });
});

describe("adapter registration", () => {
  it("self-registers into the process-wide registry on import", () => {
    expect(catalogAdapterRegistry.has("shopify")).toBe(true);
    expect(catalogAdapterRegistry.get("shopify")).toBe(shopifyAdapter);
  });
  it("registerShopifyAdapter installs into an explicit registry", () => {
    const registry = new CatalogAdapterRegistry();
    registerShopifyAdapter(registry);
    expect(registry.get("shopify")).toBe(shopifyAdapter);
  });
});
