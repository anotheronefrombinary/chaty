/**
 * A thin WooCommerce REST API v3 client (§11.2) built on the injectable
 * CatalogFetchLike — no SDK, no direct global-fetch coupling, so every request
 * is mockable in tests and the whole adapter runs without a live store.
 *
 * Auth: HTTP Basic with the tenant's consumer key/secret over HTTPS (the
 * WooCommerce-recommended scheme). The credentials live only in the
 * Authorization header — never in the URL/query (which would leak into WP access
 * logs) and never logged here.
 *
 * Pagination: the CatalogFetchLike surface intentionally exposes no response
 * headers, so we page by result size — request per_page=100 and stop when a page
 * returns fewer than a full page (WooCommerce's documented last-page signal),
 * with a hard page cap as an infinite-loop backstop.
 */
import { Buffer } from "node:buffer";
import { normalizeStoreCurrency } from "../normalize";
import type { CatalogFetchLike } from "../types";
import type { WooProduct, WooVariation } from "./types";

/** WooCommerce caps per_page at 100. */
export const WOO_PER_PAGE = 100;
/** Backstops so a misbehaving store can never spin forever. */
export const MAX_PRODUCT_PAGES = 2000; // up to 200k products
export const MAX_VARIATION_PAGES = 200; // up to 20k variations per product

/** A WooCommerce request/shape failure. Its message never contains secrets. */
export class WooError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WooError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a tenant-supplied store URL to the REST v3 base
 * (`https://host/wp-json/wc/v3`). Rejects a non-http(s) URL with a clear WooError
 * (→ the dispatcher marks the connection failed, never a crash).
 */
export function buildBaseUrl(storeUrl: string): string {
  const trimmed = storeUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WooError("woocommerce: storeUrl is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new WooError("woocommerce: storeUrl must be an http(s) URL");
  }
  if (/\/wp-json\/wc\/v3$/.test(trimmed)) return trimmed;
  return `${trimmed}/wp-json/wc/v3`;
}

/** HTTP Basic auth header for the consumer key/secret. */
export function basicAuthHeader(consumerKey: string, consumerSecret: string): string {
  const token = Buffer.from(`${consumerKey}:${consumerSecret}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

export interface WooClientConfig {
  /** `https://host/wp-json/wc/v3` (from buildBaseUrl). */
  baseUrl: string;
  /** `Basic …` (from basicAuthHeader). */
  authHeader: string;
  /** Injectable HTTP (adapter passes ctx.fetchImpl or a global-fetch wrapper). */
  http: CatalogFetchLike;
  perPage?: number;
}

export class WooRestClient {
  private readonly perPage: number;

  constructor(private readonly cfg: WooClientConfig) {
    this.perPage = cfg.perPage ?? WOO_PER_PAGE;
  }

  private async getJson<T>(
    path: string,
    query: Record<string, string | number> = {},
  ): Promise<T> {
    const url = new URL(`${this.cfg.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, String(value));
    }
    let res: Awaited<ReturnType<CatalogFetchLike>>;
    try {
      res = await this.cfg.http(url.toString(), {
        method: "GET",
        headers: { Authorization: this.cfg.authHeader, Accept: "application/json" },
      });
    } catch (err) {
      throw new WooError(
        `woocommerce GET ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      // Status only — the body of a 401/403 can echo request context; never
      // surface it (and never the Authorization header).
      throw new WooError(`woocommerce GET ${path} → HTTP ${res.status}`);
    }
    const body = await res.text();
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new WooError(`woocommerce GET ${path}: response was not valid JSON`);
    }
  }

  /** One page of published products (id-ordered for stable pagination). */
  async listProductsPage(page: number): Promise<WooProduct[]> {
    const data = await this.getJson<unknown>("/products", {
      per_page: this.perPage,
      page,
      status: "publish",
      orderby: "id",
      order: "asc",
    });
    if (!Array.isArray(data)) {
      throw new WooError("woocommerce /products: expected a JSON array");
    }
    return data as WooProduct[];
  }

  /** Every published product across all pages. */
  async listAllProducts(): Promise<WooProduct[]> {
    const all: WooProduct[] = [];
    for (let page = 1; page <= MAX_PRODUCT_PAGES; page++) {
      const batch = await this.listProductsPage(page);
      all.push(...batch);
      if (batch.length < this.perPage) break;
    }
    return all;
  }

  /** One page of a product's variations. */
  async listVariationsPage(productId: number, page: number): Promise<WooVariation[]> {
    const data = await this.getJson<unknown>(`/products/${productId}/variations`, {
      per_page: this.perPage,
      page,
      orderby: "id",
      order: "asc",
    });
    if (!Array.isArray(data)) {
      throw new WooError(
        `woocommerce /products/${productId}/variations: expected a JSON array`,
      );
    }
    return data as WooVariation[];
  }

  /** Every variation of one product across all pages. */
  async listAllVariations(productId: number): Promise<WooVariation[]> {
    const all: WooVariation[] = [];
    for (let page = 1; page <= MAX_VARIATION_PAGES; page++) {
      const batch = await this.listVariationsPage(productId, page);
      all.push(...batch);
      if (batch.length < this.perPage) break;
    }
    return all;
  }

  /**
   * The store's configured currency from `GET /settings/general`
   * (`woocommerce_currency`). The endpoint returns either an ARRAY of setting
   * rows or an object keyed by setting id (version-dependent) — we handle both.
   * Returns a canonical ISO-4217 code, or null when it can't be read/parsed
   * (nothing silently defaults to USD, §11.2).
   */
  async fetchCurrency(): Promise<string | null> {
    const data = await this.getJson<unknown>("/settings/general");
    let raw: unknown;
    if (Array.isArray(data)) {
      const row = data.find(
        (r) => isObject(r) && r["id"] === "woocommerce_currency",
      );
      if (isObject(row)) raw = row["value"] ?? row["default"];
    } else if (isObject(data)) {
      const setting = data["woocommerce_currency"];
      if (isObject(setting)) raw = setting["value"] ?? setting["default"];
      else raw = setting;
    }
    return normalizeStoreCurrency(raw);
  }
}

/**
 * Default CatalogFetchLike over Node's global fetch — used only at runtime when
 * the dispatcher injects no fetchImpl. Tests always inject a mock, so this is
 * never exercised under test.
 */
export const defaultWooFetch: CatalogFetchLike = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
    json: () => res.json(),
  };
};
