/**
 * A thin CS-Cart admin REST client (§11.2) over the injectable CatalogFetchLike —
 * no SDK, no direct global-fetch coupling, so every request is mockable in tests
 * and the whole adapter runs without a live store.
 *
 * Auth: HTTP Basic with the admin email + API key over HTTPS (the CS-Cart admin
 * REST scheme). The credentials live only in the Authorization header — never in
 * the URL/query and never logged here.
 *
 * Pagination: CS-Cart list endpoints take `page` + `items_per_page` and wrap the
 * rows in an entity-keyed envelope ({ products: [...], params: {...} }). We page
 * by result size — stop when a page returns fewer than a full page — with a hard
 * page cap as an infinite-loop backstop.
 */
import { Buffer } from "node:buffer";
import { normalizeStoreCurrency } from "../normalize";
import type { CatalogFetchLike } from "../types";
import type {
  CsCartCategory,
  CsCartCombination,
  CsCartOption,
  CsCartProduct,
} from "./types";

/** CS-Cart default/most-common page size. */
export const CSCART_PER_PAGE = 100;
export const MAX_PRODUCT_PAGES = 2000;
export const MAX_LIST_PAGES = 200;

/** A CS-Cart request/shape failure. Its message never contains secrets. */
export class CsCartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsCartError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a tenant-supplied store URL to the REST base (`https://host/api`).
 * Rejects a non-http(s)/malformed URL with a clear CsCartError.
 */
export function buildApiBase(storeUrl: string): string {
  const trimmed = storeUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CsCartError("cscart: storeUrl is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CsCartError("cscart: storeUrl must be an http(s) URL");
  }
  if (/\/api$/.test(trimmed)) return trimmed;
  return `${trimmed}/api`;
}

/** HTTP Basic auth header for the admin email + API key. */
export function basicAuthHeader(adminEmail: string, apiKey: string): string {
  const token = Buffer.from(`${adminEmail}:${apiKey}`, "utf8").toString("base64");
  return `Basic ${token}`;
}

/**
 * Pull a list out of a CS-Cart envelope. Prefers the named key
 * ({ products: [...] }); falls back to the first array-valued property so a
 * version that renames the wrapper still works; a bare array is returned as-is.
 */
export function unwrapList<T>(data: unknown, key: string): T[] {
  if (Array.isArray(data)) return data as T[];
  if (isObject(data)) {
    const named = data[key];
    if (Array.isArray(named)) return named as T[];
    for (const value of Object.values(data)) {
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

export interface CsCartClientConfig {
  /** `https://host/api` (from buildApiBase). */
  baseUrl: string;
  /** `Basic …` (from basicAuthHeader). */
  authHeader: string;
  /** Injectable HTTP (adapter passes ctx.fetchImpl or a global-fetch wrapper). */
  http: CatalogFetchLike;
  perPage?: number;
}

export class CsCartRestClient {
  private readonly perPage: number;

  constructor(private readonly cfg: CsCartClientConfig) {
    this.perPage = cfg.perPage ?? CSCART_PER_PAGE;
  }

  private async getJson<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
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
      throw new CsCartError(
        `cscart GET ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      // Status only — a 401/403 body can echo request context; never surface it.
      throw new CsCartError(`cscart GET ${path} → HTTP ${res.status}`);
    }
    const body = await res.text();
    try {
      return JSON.parse(body) as T;
    } catch {
      throw new CsCartError(`cscart GET ${path}: response was not valid JSON`);
    }
  }

  /** One page of active products. */
  async listProductsPage(page: number): Promise<CsCartProduct[]> {
    const data = await this.getJson<unknown>("/products", {
      page,
      items_per_page: this.perPage,
      status: "A",
    });
    return unwrapList<CsCartProduct>(data, "products");
  }

  /** Every active product across all pages. */
  async listAllProducts(): Promise<CsCartProduct[]> {
    const all: CsCartProduct[] = [];
    for (let page = 1; page <= MAX_PRODUCT_PAGES; page++) {
      const batch = await this.listProductsPage(page);
      all.push(...batch);
      if (batch.length < this.perPage) break;
    }
    return all;
  }

  /** Every category across all pages (`/categories`), for tree/path resolution (§3). */
  async listCategories(): Promise<CsCartCategory[]> {
    const all: CsCartCategory[] = [];
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const data = await this.getJson<unknown>("/categories", {
        page,
        items_per_page: this.perPage,
      });
      const batch = unwrapList<CsCartCategory>(data, "categories");
      all.push(...batch);
      if (batch.length < this.perPage) break;
    }
    return all;
  }

  /**
   * Detail-GET every listed product (`/products/:id`) under a bounded concurrency
   * — the §3 request-count budget: the LIST rows carry no tiers/shipping/category
   * ids, so v1.3 does one detail GET per product. Runs through the same
   * retry/backoff client; a per-id failure yields null (logged upstream), never a
   * whole-batch crash. Returns a Map keyed by the requested id (string).
   */
  async getProductsDetailBatch(
    ids: string[],
    concurrency = 4,
  ): Promise<Map<string, CsCartProduct | null>> {
    const out = new Map<string, CsCartProduct | null>();
    const unique = [...new Set(ids.map((id) => String(id)))];
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = cursor++;
        if (i >= unique.length) return;
        const id = unique[i]!;
        try {
          out.set(id, await this.getProduct(id));
        } catch {
          out.set(id, null);
        }
      }
    };
    const lanes = Math.max(1, Math.min(concurrency, unique.length));
    await Promise.all(Array.from({ length: lanes }, () => worker()));
    return out;
  }

  /** A single product's full detail (product_options, product_features, variation fields). */
  async getProduct(productId: string): Promise<CsCartProduct | null> {
    const data = await this.getJson<unknown>(`/products/${productId}`);
    if (isObject(data) && ("product_id" in data || "product" in data)) {
      return data as unknown as CsCartProduct;
    }
    // Some deployments still wrap the detail in an envelope.
    const list = unwrapList<CsCartProduct>(data, "products");
    return list[0] ?? null;
  }

  /** The product's options (with their selectable variants), for combination name resolution. */
  async getProductOptions(productId: string): Promise<CsCartOption[]> {
    const data = await this.getJson<unknown>("/options", { product_id: productId });
    return unwrapList<CsCartOption>(data, "options");
  }

  /** Every inventory combination of a product across all pages (one variant per combo). */
  async listCombinations(productId: string): Promise<CsCartCombination[]> {
    const all: CsCartCombination[] = [];
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const data = await this.getJson<unknown>("/combinations", {
        product_id: productId,
        page,
        items_per_page: this.perPage,
      });
      const batch = unwrapList<CsCartCombination>(data, "combinations");
      all.push(...batch);
      if (batch.length < this.perPage) break;
    }
    return all;
  }

  /**
   * The store's primary currency code from `/api/currencies` (the currency whose
   * `is_primary` is "Y"). Returns a canonical ISO-4217 code, or null when it
   * can't be read/parsed (nothing silently defaults to USD, §11.2).
   */
  async fetchCurrency(): Promise<string | null> {
    const data = await this.getJson<unknown>("/currencies");
    const rows = unwrapList<Record<string, unknown>>(data, "currencies");
    const primary = rows.find((r) => String(r["is_primary"] ?? "").toUpperCase() === "Y") ?? rows[0];
    return primary ? normalizeStoreCurrency(primary["currency_code"]) : null;
  }
}

/**
 * Default CatalogFetchLike over Node's global fetch — used only at runtime when
 * the dispatcher injects no fetchImpl. Tests always inject a mock, so this is
 * never exercised under test.
 */
export const defaultCsCartFetch: CatalogFetchLike = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
    json: () => res.json(),
  };
};
