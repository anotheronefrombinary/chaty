/**
 * CsCartAdapter + CsCartRestClient tests (§11.2) — the whole live-HTTP path
 * exercised against a MOCK CatalogFetchLike (no store, no credentials). Asserts
 * BOTH variant mechanisms (option combinations + product-variation groups),
 * feature→attribute mapping, member detail-enrichment, currency, Basic auth,
 * pagination, credential gating, and registration.
 */
import { describe, expect, it } from "vitest";
import { CatalogAdapterRegistry, catalogAdapterRegistry } from "../registry";
import type { CatalogFetchContext, CatalogFetchLike, CatalogSyncLogRecord } from "../types";
import { CsCartAdapter } from "./adapter";
import {
  basicAuthHeader,
  buildApiBase,
  CsCartError,
  CsCartRestClient,
  unwrapList,
} from "./client";
import { registerCsCartAdapter, csCartAdapter } from "./index";
import type { CsCartCategory, CsCartCombination, CsCartOption, CsCartProduct } from "./types";

const STORE = "https://shop.example.com";
const CREDS = { adminEmail: "admin@shop.com", apiKey: "key_x", storeUrl: STORE };

interface Routes {
  currency?: string;
  currencyStatus?: number;
  productPages?: CsCartProduct[][];
  details?: Record<string, CsCartProduct>;
  options?: Record<string, CsCartOption[]>;
  combinations?: Record<string, CsCartCombination[]>;
  categories?: CsCartCategory[];
}
interface Call {
  url: string;
  pathname: string;
  headers: Record<string, string>;
}

function makeHttp(routes: Routes, calls: Call[] = []): CatalogFetchLike {
  return async (url, init) => {
    const u = new URL(url);
    calls.push({ url, pathname: u.pathname, headers: (init?.headers ?? {}) as Record<string, string> });
    const reply = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    });

    if (u.pathname.endsWith("/currencies")) {
      if (routes.currencyStatus && routes.currencyStatus >= 400) return reply(null, routes.currencyStatus);
      return reply({ currencies: [{ currency_code: routes.currency ?? "USD", is_primary: "Y" }] });
    }
    if (u.pathname.endsWith("/categories")) {
      const page = Number(u.searchParams.get("page") ?? "1");
      return reply({ categories: page === 1 ? routes.categories ?? [] : [] });
    }
    const detail = u.pathname.match(/\/products\/(\d+)$/);
    if (detail) {
      return reply(routes.details?.[detail[1]!] ?? null);
    }
    if (u.pathname.endsWith("/products")) {
      const page = Number(u.searchParams.get("page") ?? "1");
      return reply({ products: routes.productPages?.[page - 1] ?? [], params: {} });
    }
    if (u.pathname.endsWith("/options")) {
      const pid = u.searchParams.get("product_id") ?? "";
      return reply({ options: routes.options?.[pid] ?? [] });
    }
    if (u.pathname.endsWith("/combinations")) {
      const pid = u.searchParams.get("product_id") ?? "";
      const page = Number(u.searchParams.get("page") ?? "1");
      return reply({ combinations: page === 1 ? routes.combinations?.[pid] ?? [] : [] });
    }
    return reply(null, 404);
  };
}

function ctx(fetchImpl: CatalogFetchLike, overrides: Partial<CatalogFetchContext> = {}): CatalogFetchContext {
  return {
    connection: { id: "c1", tenantId: "t1", platform: "cscart", currency: null, status: "active", credentials: {} },
    currency: null,
    fetchImpl,
    logger: () => {},
    ...overrides,
  };
}

const MUG: CsCartProduct = { product_id: 2, product: "Mug", product_code: "MUG", price: "9.00", amount: "3", tracking: "B", status: "A" };

const TEE: CsCartProduct = {
  product_id: 5,
  product: "Tee",
  price: "20.00",
  list_price: "25.00",
  has_options: "Y",
  status: "A",
  product_features: { "9": { feature_id: 9, feature_type: "E", description: "Brand", variant: "Acme" } },
};
const TEE_OPTIONS: CsCartOption[] = [
  { option_id: 3, option_name: "Color", variants: [{ variant_id: 12, variant_name: "Red", modifier: "0", modifier_type: "A" }, { variant_id: 13, variant_name: "Blue", modifier: "2.00", modifier_type: "A" }] },
];
const TEE_COMBOS: CsCartCombination[] = [
  { combination_hash: "h1", combination: { "3": "12" }, product_code: "TEE-R", amount: 4 },
  { combination_hash: "h2", combination: { "3": "13" }, product_code: "TEE-B", amount: 1 },
];

const GROUP_PARENT: CsCartProduct = {
  product_id: 10,
  product: "Shirt",
  product_code: "SH-RED",
  price: "30.00",
  amount: "5",
  tracking: "B",
  status: "A",
  variation_group_id: 1,
  variation_parent_product_id: 10,
  variation_feature_ids: [7],
  product_features: { "7": { feature_id: 7, feature_type: "S", description: "Color", variant: "Red" } },
};
const GROUP_CHILD: CsCartProduct = {
  product_id: 11,
  product: "Shirt Blue",
  product_code: "SH-BLUE",
  price: "32.00",
  amount: "0",
  tracking: "B",
  status: "A",
  variation_group_id: 1,
  variation_parent_product_id: 10,
  variation_feature_ids: [7],
  product_features: { "7": { feature_id: 7, feature_type: "S", description: "Color", variant: "Blue" } },
};

describe("CsCartAdapter.fetchProducts", () => {
  it("maps a simple product, a combination product, and a variation group", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      {
        currency: "GEL",
        productPages: [[MUG, TEE, GROUP_PARENT, GROUP_CHILD]],
        options: { "5": TEE_OPTIONS },
        combinations: { "5": TEE_COMBOS },
      },
      calls,
    );
    const out = await new CsCartAdapter().fetchProducts(CREDS, ctx(http));

    expect(out.map((p) => p.externalId).sort()).toEqual(["10", "2", "5"].sort());
    expect(out.every((p) => p.currency === "GEL")).toBe(true);

    const mug = out.find((p) => p.externalId === "2")!;
    expect(mug.productType).toBe("simple");

    const tee = out.find((p) => p.externalId === "5")!;
    expect(tee.productType).toBe("variable");
    expect(tee.brand).toBe("Acme");
    expect(tee.options).toEqual([{ name: "Color", values: ["Red", "Blue"] }]);
    expect(tee.variants.map((v) => v.externalId)).toEqual(["h1", "h2"]);

    const shirt = out.find((p) => p.externalId === "10")!;
    expect(shirt.productType).toBe("variable");
    expect(shirt.options).toEqual([{ name: "Color", values: ["Red", "Blue"] }]);
    expect(shirt.variants.map((v) => v.externalId)).toEqual(["10", "11"]);

    // Basic auth over the injected client; combos fetched only for the has_options product.
    const productsCall = calls.find((c) => c.pathname.endsWith("/products"))!;
    expect(productsCall.headers["Authorization"]).toBe(basicAuthHeader("admin@shop.com", "key_x"));
    const comboCalls = calls.filter((c) => c.pathname.endsWith("/combinations"));
    expect(comboCalls.every((c) => c.url.includes("product_id=5"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/options") && c.url.includes("product_id=5"))).toBe(true);
  });

  it("enriches a variation member that lacks embedded features via a detail fetch", async () => {
    const calls: Call[] = [];
    const { product_features: _lean, ...leanChild } = GROUP_CHILD;
    const http = makeHttp(
      {
        currency: "USD",
        productPages: [[GROUP_PARENT, leanChild]],
        details: { "11": GROUP_CHILD }, // detail carries the Color=Blue feature
      },
      calls,
    );
    const out = await new CsCartAdapter().fetchProducts(CREDS, ctx(http));
    const shirt = out[0]!;
    expect(shirt.variants.map((v) => v.optionValues)).toEqual([{ Color: "Red" }, { Color: "Blue" }]);
    expect(calls.some((c) => c.pathname === "/api/products/11")).toBe(true);
  });

  it("keeps the last-known currency when /currencies fails (non-fatal)", async () => {
    const logs: CatalogSyncLogRecord[] = [];
    const http = makeHttp({ currencyStatus: 500, productPages: [[MUG]] });
    const out = await new CsCartAdapter().fetchProducts(CREDS, ctx(http, { currency: "USD", logger: (r) => logs.push(r) }));
    expect(out).toHaveLength(1);
    expect(out[0]!.currency).toBe("USD");
    expect(logs.some((l) => l.event === "sync_currency_error")).toBe(true);
  });

  it("throws a clear error on invalid credentials (a failed-connection, not a crash)", async () => {
    await expect(new CsCartAdapter().fetchProducts({}, ctx(makeHttp({})))).rejects.toThrow(/invalid credentials/);
    await expect(
      new CsCartAdapter().fetchProducts({ adminEmail: "a@b.com", apiKey: "k" }, ctx(makeHttp({}))),
    ).rejects.toThrow(/invalid credentials/);
  });

  it("returns [] for a store with no active products", async () => {
    const out = await new CsCartAdapter().fetchProducts(CREDS, ctx(makeHttp({ currency: "USD", productPages: [[]] })));
    expect(out).toEqual([]);
  });

  it("spends exactly listPages + N /products requests (§3 detail-GET budget)", async () => {
    const calls: Call[] = [];
    // 5 lean list rows over one list page; each carries its detail (with tiers).
    const rows: CsCartProduct[] = [1, 2, 3, 4, 5].map((n) => ({ product_id: n, product: `P${n}`, price: "5.00" }));
    const details: Record<string, CsCartProduct> = {};
    for (const n of [1, 2, 3, 4, 5]) {
      details[String(n)] = {
        product_id: n,
        product: `P${n}`,
        price: "5.00",
        prices: [{ usergroup_id: 0, lower_limit: 10, price: "4.00" }],
      };
    }
    const http = makeHttp({ currency: "USD", productPages: [rows], details }, calls);
    const out = await new CsCartAdapter().fetchProducts(CREDS, ctx(http));
    expect(out).toHaveLength(5);
    // detail supersedes the list row → the tier is present.
    expect(out[0]!.variants[0]!.tiers).toEqual([{ minQty: 10, unitPrice: "4.00" }]);

    // Count ONLY /products list + detail URLs (combinations/options excluded).
    const productUrls = calls.filter(
      (c) => /\/products$/.test(c.pathname) || /\/products\/\d+$/.test(c.pathname),
    );
    const listCalls = productUrls.filter((c) => /\/products$/.test(c.pathname));
    const detailCalls = productUrls.filter((c) => /\/products\/\d+$/.test(c.pathname));
    expect(listCalls).toHaveLength(1); // 1 × /products?page=1…
    expect(detailCalls).toHaveLength(5); // 5 × /products/<id>
    expect(productUrls).toHaveLength(6); // listPages(1) + N(5)
  });

  it("resolves category paths from the fetched /categories tree (main_category first)", async () => {
    const categories: CsCartCategory[] = [
      { category_id: 100, parent_id: 0, category: "Home" },
      { category_id: 200, parent_id: 100, category: "Kitchen" },
    ];
    const detail: CsCartProduct = {
      product_id: 7,
      product: "Kettle",
      price: "40.00",
      main_category: 200,
      category_ids: [100, 200],
    };
    const http = makeHttp({ currency: "USD", productPages: [[{ product_id: 7, product: "Kettle", price: "40.00" }]], details: { "7": detail }, categories });
    const out = await new CsCartAdapter().fetchProducts(CREDS, ctx(http));
    // main_category (200 → Kitchen) is primary; 100 (Home) follows; deduped.
    expect(out[0]!.categories).toEqual([
      { name: "Kitchen", externalId: "200", parentExternalId: "100" },
      { name: "Home", externalId: "100" },
    ]);
  });
});

describe("CsCartAdapter.fetchCategories", () => {
  it("maps the /categories tree to NormalizedCategoryNode[] (root parent dropped)", async () => {
    const categories: CsCartCategory[] = [
      { category_id: 100, parent_id: 0, category: "Home" },
      { category_id: 200, parent_id: 100, category: "Kitchen" },
      { category_id: 0, parent_id: 0, category: "Bogus" }, // id 0 dropped
    ];
    const out = await new CsCartAdapter().fetchCategories(CREDS, ctx(makeHttp({ categories })));
    expect(out).toEqual([
      { externalId: "100", name: "Home" },
      { externalId: "200", name: "Kitchen", parentExternalId: "100" },
    ]);
  });
});

describe("CsCartRestClient", () => {
  const baseUrl = buildApiBase(STORE);
  const authHeader = basicAuthHeader("a@b.com", "k");

  it("pages products until a short page", async () => {
    const calls: Call[] = [];
    const http = makeHttp(
      { productPages: [[{ product_id: 1 }, { product_id: 2 }], [{ product_id: 3 }]] },
      calls,
    );
    const client = new CsCartRestClient({ baseUrl, authHeader, http, perPage: 2 });
    const all = await client.listAllProducts();
    expect(all.map((p) => p.product_id)).toEqual([1, 2, 3]);
    expect(calls.length).toBe(2);
  });

  it("reads the primary currency from /currencies", async () => {
    const http: CatalogFetchLike = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ currencies: [{ currency_code: "eur", is_primary: "N" }, { currency_code: "gel", is_primary: "Y" }] }),
    });
    const client = new CsCartRestClient({ baseUrl, authHeader, http });
    expect(await client.fetchCurrency()).toBe("GEL");
  });

  it("throws CsCartError on a non-2xx response", async () => {
    const http: CatalogFetchLike = async () => ({ ok: false, status: 401, text: async () => "unauthorized" });
    const client = new CsCartRestClient({ baseUrl, authHeader, http });
    await expect(client.listProductsPage(1)).rejects.toBeInstanceOf(CsCartError);
  });
});

describe("buildApiBase / unwrapList", () => {
  it("normalizes the store URL to the /api base and is idempotent", () => {
    expect(buildApiBase("https://shop.example.com/")).toBe("https://shop.example.com/api");
    expect(buildApiBase("https://shop.example.com/api")).toBe("https://shop.example.com/api");
  });
  it("rejects a non-http(s) URL", () => {
    expect(() => buildApiBase("ftp://shop.example.com")).toThrow(CsCartError);
    expect(() => buildApiBase("not a url")).toThrow(CsCartError);
  });
  it("unwraps a named envelope, a renamed one, and a bare array", () => {
    expect(unwrapList<number>({ products: [1, 2] }, "products")).toEqual([1, 2]);
    expect(unwrapList<number>({ items: [3] }, "products")).toEqual([3]);
    expect(unwrapList<number>([4, 5], "products")).toEqual([4, 5]);
    expect(unwrapList<number>({ params: {} }, "products")).toEqual([]);
  });
});

describe("adapter registration", () => {
  it("self-registers into the process-wide registry on import", () => {
    expect(catalogAdapterRegistry.has("cscart")).toBe(true);
    expect(catalogAdapterRegistry.get("cscart")).toBe(csCartAdapter);
  });
  it("registerCsCartAdapter installs into an explicit registry", () => {
    const registry = new CatalogAdapterRegistry();
    registerCsCartAdapter(registry);
    expect(registry.get("cscart")).toBe(csCartAdapter);
  });
});
