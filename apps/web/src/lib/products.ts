/**
 * Client-side contract for the admin products API (SPEC §6), reconciled
 * against the delivered @chaty/core exports. This is the ONLY module in
 * apps/web that imports from @chaty/core/products and /csv.
 *
 * Route shapes (the core agent owns the handlers):
 *   GET    /api/admin/products?search=&page=&pageSize=  → ProductListResult
 *   POST   /api/admin/products                          → created product
 *   PATCH  /api/admin/products/:id                      → updated product
 *   DELETE /api/admin/products/:id                      → deactivated product
 *   POST   /api/admin/products/import-csv               → ImportProductsResult
 */
// Type-only imports are erased at build time — the client bundle must never
// pull @chaty/core's service chain (it reaches @chaty/db → pg → node:net).
import type {
  CreateProductInput,
  UpdateProductInput,
} from "@chaty/core/products";
import type {
  ImportProductsResult,
  ProductCsvMapping,
} from "@chaty/core/csv";
// Runtime import from the browser-safe "./csv/parse" subpath: parseCsv runs
// in the browser per SPEC §6 without dragging the pg-dependent import
// service (the "./csv" barrel chains to @chaty/db → pg → node:net) into the
// client bundle.
import { CsvParseError, parseCsv } from "@chaty/core/csv/parse";

import { apiFetch } from "@/lib/api";

export { CsvParseError, parseCsv };
export type {
  CreateProductInput,
  UpdateProductInput,
  ImportProductsResult,
  ProductCsvMapping,
};

/**
 * Mirrors MAX_IMPORT_ROWS in @chaty/core/csv/import.ts. Kept as a literal
 * because the authoritative constant lives next to the pg-dependent import
 * service — the server enforces the real limit; this is a friendlier
 * pre-check.
 */
export const MAX_IMPORT_ROWS = 5000;

// ---------------------------------------------------------------------------
// Serialized row types — @chaty/core returns drizzle rows; over JSON the
// timestamps become ISO strings and numerics stay strings (money rule).
// ---------------------------------------------------------------------------

export type ProductType = "simple" | "variable";
export type StockStatus = "in_stock" | "out_of_stock" | "unknown";

export interface ProductOption {
  name: string;
  values: string[];
}

export interface AdminVariant {
  id: string;
  productId: string;
  sku: string | null;
  /** {"size":"m"} — keys/values normalized by the service on write. */
  optionValues: Record<string, string>;
  price: string;
  compareAtPrice: string | null;
  currency: string;
  stockStatus: StockStatus;
  stockQty: number | null;
  imageUrl: string | null;
  externalId: string | null;
  active: boolean;
  updatedAt: string;
}

export interface AdminProduct {
  id: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  productType: ProductType;
  options: ProductOption[];
  attributes: Record<string, string>;
  imageUrl: string | null;
  url: string | null;
  active: boolean;
  source: string;
  externalId: string | null;
  /** Filter-only per SPEC §4 — never display; derive shown prices from variants. */
  priceMin: string | null;
  priceMax: string | null;
  currency: string;
  updatedAt: string;
  variants: AdminVariant[];
}

export interface ProductListParams {
  search?: string;
  page: number;
  pageSize: number;
}

export interface ProductListResponse {
  items: AdminProduct[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Displayed price range, derived from active variants (SPEC §4/§16.4:
 * price_min/max are range-filter columns, never shown to anyone). Picks
 * min/max by numeric ordering but displays the original numeric(12,2)
 * strings — no arithmetic is ever performed on prices.
 */
export function variantPriceRange(product: AdminProduct): {
  min: string | null;
  max: string | null;
} {
  let min: string | null = null;
  let max: string | null = null;
  for (const variant of product.variants) {
    if (!variant.active) continue;
    if (min === null || Number(variant.price) < Number(min)) {
      min = variant.price;
    }
    if (max === null || Number(variant.price) > Number(max)) {
      max = variant.price;
    }
  }
  return { min, max };
}

// ---------------------------------------------------------------------------
// CSV column mapping (mirrors @chaty/core/csv productCsvMappingSchema —
// mapping values are column HEADER NAMES; rows include the header row)
// ---------------------------------------------------------------------------

export const CSV_FIELDS = [
  { key: "name", label: "Name", required: true },
  { key: "price", label: "Price", required: true },
  { key: "sku", label: "SKU", required: false },
  { key: "description", label: "Description", required: false },
  { key: "brand", label: "Brand", required: false },
  { key: "category", label: "Category", required: false },
  { key: "stock_qty", label: "Stock quantity", required: false },
  { key: "image_url", label: "Image URL", required: false },
] as const;

export type CsvField = (typeof CSV_FIELDS)[number]["key"];

const HEADER_GUESSES: Record<string, CsvField> = {
  name: "name",
  title: "name",
  product: "name",
  productname: "name",
  price: "price",
  regularprice: "price",
  amount: "price",
  sku: "sku",
  code: "sku",
  articul: "sku",
  description: "description",
  desc: "description",
  brand: "brand",
  vendor: "brand",
  manufacturer: "brand",
  category: "category",
  categories: "category",
  stock: "stock_qty",
  qty: "stock_qty",
  quantity: "stock_qty",
  stockqty: "stock_qty",
  instock: "stock_qty",
  image: "image_url",
  imageurl: "image_url",
  img: "image_url",
  picture: "image_url",
};

/** Best-effort field guess for a CSV header ("Product Name" → "name"). */
export function guessCsvField(header: string): CsvField | null {
  const normalized = header.toLowerCase().replace(/[^a-z]/g, "");
  return HEADER_GUESSES[normalized] ?? null;
}

export interface CsvImportPayload {
  /** product field → CSV column header name */
  mapping: ProductCsvMapping;
  /** raw parseCsv output — header row first */
  rows: string[][];
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

export function listProducts(
  params: ProductListParams,
): Promise<ProductListResponse> {
  const search = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  if (params.search) search.set("search", params.search);
  return apiFetch<ProductListResponse>(`/api/admin/products?${search}`);
}

/**
 * Payloads are typed against the shared @chaty/core zod schemas
 * (CreateProductInput/UpdateProductInput are their z.input types); the routes
 * run the schemas themselves — runtime parsing here would pull the service
 * chain into the client bundle.
 */
export function createProduct(
  payload: CreateProductInput,
): Promise<AdminProduct> {
  return apiFetch<AdminProduct>("/api/admin/products", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateProduct(
  id: string,
  payload: UpdateProductInput,
): Promise<AdminProduct> {
  return apiFetch<AdminProduct>(
    `/api/admin/products/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(payload) },
  );
}

/** Soft delete (SPEC §6): active=false; history and re-imports keep working. */
export function deactivateProduct(
  id: string,
): Promise<{ ok: boolean; product: AdminProduct }> {
  return apiFetch<{ ok: boolean; product: AdminProduct }>(
    `/api/admin/products/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function importProductsCsv(
  payload: CsvImportPayload,
): Promise<ImportProductsResult> {
  return apiFetch<ImportProductsResult>("/api/admin/products/import-csv", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
