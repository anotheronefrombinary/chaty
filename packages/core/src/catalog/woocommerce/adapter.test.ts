/**
 * WooCommerceAdapter + WooRestClient tests (§11.2) — the whole live-HTTP path
 * exercised against a MOCK CatalogFetchLike (no store, no credentials). Asserts
 * option/variant/price/currency mapping, product + variation pagination, the
 * skip-unmapped warning rows, Basic auth, credential gating, and registration.
 */
import { describe, expect, it, vi } from "vitest";
import { CatalogAdapterRegistry } from "../registry";
import { catalogAdapterRegistry } from "../registry";
import type { CatalogFetchContext, CatalogFetchLike, CatalogSyncLogRecord } from "../types";
import { WooCommerceAdapter } from "./adapter";
import { basicAuthHeader, buildBaseUrl, WooError, WooRestClient } from "./client";
import { registerWooCommerceAdapter, wooCommerceAdapter } from "./index";
import type { WooProduct, WooVariation } from "./types";

const STORE = "https://shop.example.com";
const CREDS = { consumerKey: "ck_x", consumerSecret: "cs_y", storeUrl: STORE };

interface MockRoutes {
  currency?: unknown;
  currencyStatus?: number;
  products?: WooProduct[][];
  variations?: Record<number, WooVariation[][]>;
  categories?: unknown[];
  units?: unknown[];
}

interface Call {
  url: string;
  headers: Record<string, string>;
}

function makeHttp(routes: MockRoutes, calls: Call[] = []): CatalogFetchLike {
  return async (url, init) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const u = new URL(url);
    const page = Number(u.searchParams.get("page") ?? "1");
    const reply = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });

    if (u.pathname.endsWith("/settings/general")) {
      if (routes.currencyStatus && routes.currencyStatus >= 400) {
        return reply(null, routes.currencyStatus);
      }
      return reply(routes.currency ?? []);
    }
    if (u.pathname.endsWith("/settings/products")) {
      return reply(routes.units ?? []);
    }
    if (u.pathname.endsWith("/products/categories")) {
      return reply(page === 1 ? routes.categories ?? [] : []);
    }
    const varMatch = u.pathname.match(/\/products\/(\d+)\/variations$/);
    if (varMatch) {
      const pages = routes.variations?.[Number(varMatch[1])] ?? [];
      return reply(pages[page - 1] ?? []);
    }
    if (/\/v3\/products$/.test(u.pathname)) {
      const pages = routes.products ?? [];
      return reply(pages[page - 1] ?? []);
    }
    return reply([], 404);
  };
}

function ctx(fetchImpl: CatalogFetchLike, overrides: Partial<CatalogFetchContext> = {}): CatalogFetchContext {
  return {
    connection: { id: "c1", tenantId: "t1", platform: "woocommerce", currency: null, status: "active", credentials: {} },
    currency: null,
    fetchImpl,
    logger: () => {},
    ...overrides,
  };
}

const CURRENCY_ARRAY = [
  { id: "woocommerce_currency", label: "Currency", value: "GEL", default: "USD" },
  { id: "woocommerce_currency_pos", value: "left" },
];

const SIMPLE_MUG: WooProduct = {
  id: 10,
  name: "Ceramic Mug",
  type: "simple",
  description: "<p>Nice mug</p>",
  permalink: "https://shop.example.com/mug",
  sku: "MUG",
  regular_price: "9.99",
  stock_status: "instock",
  stock_quantity: 5,
  categories: [{ name: "Mugs" }],
  images: [{ src: "https://shop.example.com/mug.jpg", position: 0 }],
  meta_data: [
    { key: "origin", value: "Georgia" },
    { key: "_edit_lock", value: "internal" },
  ],
  attributes: [{ name: "Material", variation: false, options: ["Ceramic"] }],
};

const VARIABLE_TEE: WooProduct = {
  id: 22,
  name: "Tee",
  type: "variable",
  permalink: "https://shop.example.com/tee",
  categories: [{ name: "Shirts" }],
  attributes: [
    { name: "Size", variation: true, options: ["S", "M"] },
    { name: "Material", variation: false, options: ["Cotton"] },
  ],
};

const TEE_VARIATIONS: WooVariation[] = [
  { id: 101, sku: "TEE-S", attributes: [{ name: "Size", option: "S" }], regular_price: "20.00", stock_status: "instock", stock_quantity: 4 },
  { id: 102, sku: "TEE-M", attributes: [{ name: "Size", option: "M" }], regular_price: "25.00", sale_price: "19.99", stock_status: "onbackorder", stock_quantity: 0 },
];

const GROUPED_BUNDLE: WooProduct = { id: 30, name: "Bundle", type: "grouped" };

describe("WooCommerceAdapter.fetchProducts", () => {
  it("maps currency, a simple product, a variable product, and skips grouped", async () => {
    const logs: CatalogSyncLogRecord[] = [];
    const calls: Call[] = [];
    const http = makeHttp(
      {
        currency: CURRENCY_ARRAY,
        products: [[SIMPLE_MUG, VARIABLE_TEE, GROUPED_BUNDLE]],
        variations: { 22: [TEE_VARIATIONS] },
      },
      calls,
    );
    const adapter = new WooCommerceAdapter();
    const out = await adapter.fetchProducts(CREDS, ctx(http, { logger: (r) => logs.push(r) }));

    // grouped skipped → 2 products.
    expect(out.map((p) => p.externalId)).toEqual(["10", "22"]);
    // store currency stamped on every row (§11.2).
    expect(out.every((p) => p.currency === "GEL")).toBe(true);

    const mug = out[0]!;
    expect(mug.productType).toBe("simple");
    expect(mug.category).toBe("Mugs");
    expect(mug.description).toBe("Nice mug");
    expect(mug.attributes).toMatchObject({ Material: "Ceramic", origin: "Georgia" });
    expect("_edit_lock" in (mug.attributes ?? {})).toBe(false);
    expect(mug.variants[0]).toMatchObject({ optionValues: {}, price: "9.99", compareAtPrice: null, stockStatus: "in_stock", stockQty: 5 });

    const tee = out[1]!;
    expect(tee.productType).toBe("variable");
    expect(tee.options).toEqual([{ name: "Size", values: ["S", "M"] }]);
    expect(tee.variants).toHaveLength(2);
    expect(tee.variants[0]).toMatchObject({ optionValues: { Size: "S" }, price: "20.00", salePrice: null, compareAtPrice: null });
    expect(tee.variants[1]).toMatchObject({ optionValues: { Size: "M" }, price: "25.00", salePrice: "19.99", compareAtPrice: null, stockStatus: "in_stock" });

    // skip-unmapped warning row for the grouped product.
    const skip = logs.find((l) => l.event === "sync_skip");
    expect(skip).toBeDefined();
    expect(String(skip!["message"])).toContain("grouped");

    // Basic auth over the injected client; secrets only in the header.
    const productsCall = calls.find((c) => c.url.includes("/v3/products?"))!;
    expect(productsCall.headers["Authorization"]).toBe(basicAuthHeader("ck_x", "cs_y"));
    expect(productsCall.url).toContain("status=publish");
    expect(productsCall.url).toContain("per_page=100");
    expect(productsCall.url).not.toContain("cs_y"); // creds never in the URL
    // one variations request, for the variable product only.
    expect(calls.filter((c) => c.url.includes("/variations")).length).toBe(1);
    expect(calls.some((c) => c.url.includes("/products/22/variations"))).toBe(true);
  });

  it("keeps the last-known currency and logs when settings fetch fails (non-fatal)", async () => {
    const logs: CatalogSyncLogRecord[] = [];
    const http = makeHttp({ currencyStatus: 500, products: [[SIMPLE_MUG]] });
    const out = await new WooCommerceAdapter().fetchProducts(
      CREDS,
      ctx(http, { currency: "USD", logger: (r) => logs.push(r) }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.currency).toBe("USD"); // fallback, not wiped
    expect(logs.some((l) => l.event === "sync_currency_error")).toBe(true);
  });

  it("throws a clear error on invalid credentials (a failed-connection, not a crash)", async () => {
    const adapter = new WooCommerceAdapter();
    await expect(adapter.fetchProducts({}, ctx(makeHttp({})))).rejects.toThrow(/invalid credentials/);
    await expect(
      adapter.fetchProducts({ consumerKey: "k", consumerSecret: "s" }, ctx(makeHttp({}))),
    ).rejects.toThrow(/invalid credentials/);
  });

  it("returns [] for a store with no published products", async () => {
    const out = await new WooCommerceAdapter().fetchProducts(CREDS, ctx(makeHttp({ currency: CURRENCY_ARRAY, products: [[]] })));
    expect(out).toEqual([]);
  });
});

describe("WooRestClient pagination", () => {
  const baseUrl = buildBaseUrl(STORE);
  const authHeader = basicAuthHeader("ck_x", "cs_y");

  it("pages products until a short page (per_page boundary)", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      { products: [[{ id: 1 } as WooProduct, { id: 2 } as WooProduct], [{ id: 3 } as WooProduct]] },
      calls,
    );
    const client = new WooRestClient({ baseUrl, authHeader, http, perPage: 2 });
    const all = await client.listAllProducts();
    expect(all.map((p) => p.id)).toEqual([1, 2, 3]);
    expect(calls.length).toBe(2); // page 1 full (2==perPage) → page 2 short → stop
  });

  it("pages variations until a short page", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      { variations: { 22: [[{ id: 1 } as WooVariation, { id: 2 } as WooVariation], [{ id: 3 } as WooVariation]] } },
      calls,
    );
    const client = new WooRestClient({ baseUrl, authHeader, http, perPage: 2 });
    const all = await client.listAllVariations(22);
    expect(all.map((v) => v.id)).toEqual([1, 2, 3]);
    expect(calls.length).toBe(2);
  });

  it("reads currency from both array and object settings shapes", async () => {
    const client = (routes: MockRoutes) => new WooRestClient({ baseUrl, authHeader, http: makeHttp(routes), perPage: 2 });
    expect(await client({ currency: CURRENCY_ARRAY }).fetchCurrency()).toBe("GEL");
    expect(await client({ currency: { woocommerce_currency: { value: "eur" } } }).fetchCurrency()).toBe("EUR");
    expect(await client({ currency: [] }).fetchCurrency()).toBeNull();
  });

  it("throws WooError on a non-2xx response", async () => {
    const http: CatalogFetchLike = async () => ({ ok: false, status: 401, text: async () => "unauthorized" });
    const client = new WooRestClient({ baseUrl, authHeader, http });
    await expect(client.listProductsPage(1)).rejects.toBeInstanceOf(WooError);
  });
});

describe("buildBaseUrl / basicAuthHeader", () => {
  it("normalizes the store URL to the REST v3 base and is idempotent", () => {
    expect(buildBaseUrl("https://shop.example.com/")).toBe("https://shop.example.com/wp-json/wc/v3");
    expect(buildBaseUrl("https://shop.example.com/wp-json/wc/v3")).toBe("https://shop.example.com/wp-json/wc/v3");
  });
  it("rejects a non-http(s) or malformed URL", () => {
    expect(() => buildBaseUrl("ftp://shop.example.com")).toThrow(WooError);
    expect(() => buildBaseUrl("not a url")).toThrow(WooError);
  });
  it("builds a correct Basic auth header", () => {
    expect(basicAuthHeader("ck", "cs")).toBe(`Basic ${Buffer.from("ck:cs").toString("base64")}`);
  });
});

describe("adapter registration", () => {
  it("self-registers into the process-wide registry on import", () => {
    expect(catalogAdapterRegistry.has("woocommerce")).toBe(true);
    expect(catalogAdapterRegistry.get("woocommerce")).toBe(wooCommerceAdapter);
  });
  it("registerWooCommerceAdapter installs into an explicit registry", () => {
    const registry = new CatalogAdapterRegistry();
    registerWooCommerceAdapter(registry);
    expect(registry.get("woocommerce")).toBe(wooCommerceAdapter);
  });
});
