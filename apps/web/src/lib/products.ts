/**
 * Client-side contract for the admin products API (SPEC §6/§7), reconciled
 * against the delivered @chaty/core exports. This is the ONLY module in
 * apps/web that imports from @chaty/core/products and /csv.
 *
 * Route shapes (the core agent owns the handlers):
 *   GET    /api/admin/products?…filters…&sort=&dir=&page=&pageSize=  → ProductListResult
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

// Relative import (not "@/lib/api"): the colocated vitest suite runs with the
// bare vitest config (no tsconfig-paths alias), and products.ts is now loaded
// by lib/products-view.test.ts — the "@/" alias resolves for next build but
// not for vitest, so this sibling import keeps the pure-logic tests runnable.
import { apiFetch } from "./api";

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

export type ProductType = "simple" | "variable" | "external";
export type StockStatus = "in_stock" | "out_of_stock" | "unknown";
export type ProductStatus = "draft" | "active" | "archived";
export type BackorderPolicy = "deny" | "allow";
export type RelationType =
  | "upsell"
  | "cross_sell"
  | "related"
  | "grouped_child"
  | "bundle_item";

export interface ProductOption {
  name: string;
  values: string[];
}

export interface PriceTier {
  minQty: number;
  unitPrice: string;
}

export interface ProductImage {
  id?: string;
  url: string;
  alt: string | null;
  position: number;
  variantId: string | null;
}

export interface ProductCategoryLink {
  id: string;
  name: string;
  isPrimary: boolean;
}

export interface ProductTagLink {
  id: string;
  name: string;
}

export interface ProductRelation {
  relation: RelationType;
  relatedProductId: string;
  /** Target product name — serialized by the admin product GET (Plan A canonical §6). */
  relatedProductName: string;
  source: string;
  position: number;
  /** null except bundle_item (Plan A canonical §6). */
  qty: number | null;
}

export interface AdminVariant {
  id: string;
  productId: string;
  sku: string | null;
  /** {"size":"m"} — keys/values normalized by the service on write. */
  optionValues: Record<string, string>;
  price: string;
  compareAtPrice: string | null;
  salePrice: string | null;
  saleStartsAt: string | null;
  saleEndsAt: string | null;
  barcode: string | null;
  weightG: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  /** null = inherit the tenant allow_backorders setting (SPEC v1.3 §1). */
  backorderPolicy: BackorderPolicy | null;
  tiers: PriceTier[];
  /** Server-computed effective-now unit price (effectiveUnitPrice at qty 1) — Plan A canonical §6; render, never recompute. */
  effectivePrice: string | null;
  onSale: boolean;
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
  /** Denormalized backcompat columns — display-only (§1). */
  brand: string | null;
  category: string | null;
  brandId: string | null;
  categories: ProductCategoryLink[];
  tags: ProductTagLink[];
  images: ProductImage[];
  relations: ProductRelation[];
  productType: ProductType;
  options: ProductOption[];
  attributes: Record<string, string>;
  imageUrl: string | null;
  url: string | null;
  active: boolean;
  status: ProductStatus;
  source: string;
  externalId: string | null;
  /** Filter-only per SPEC §4 — never display; the shown range is `priceRange` below. */
  priceMin: string | null;
  priceMax: string | null;
  /** Server-computed effective-now range (Plan A canonical §6, §2/§7): the list/detail serializers emit min/max of active variants' `effectivePrice`, or null when no active variant has a price. Rendered verbatim by `displayPriceRange`; its per-variant selection is now a belt-and-suspenders fallback for the null case. */
  priceRange: { min: string; max: string } | null;
  currency: string;
  slug: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  minOrderQty: number | null;
  maxOrderQty: number | null;
  qtyStep: number | null;
  soldIndividually: boolean;
  requiresShipping: boolean;
  virtual: boolean;
  externalUrl: string | null;
  externalButtonText: string | null;
  ratingAvg: string | null;
  ratingCount: number | null;
  updatedAt: string;
  variants: AdminVariant[];
}

export interface ProductListResponse {
  items: AdminProduct[];
  total: number;
  page: number;
  pageSize: number;
}

export type StockFilter = "in_stock" | "out_of_stock";
export type ProductSort = "name" | "price" | "updated";
export type SortDir = "asc" | "desc";

export interface ProductListParams {
  search?: string;
  page: number;
  pageSize: number;
  status?: ProductStatus;
  /** Matches the node AND its subtree server-side (resolveCategoryFilter, §6). */
  categoryId?: string;
  brandId?: string;
  tagId?: string;
  stock?: StockFilter;
  source?: string;
  sort?: ProductSort;
  dir?: SortDir;
}

/** Pure — unit-tested. Omits unset filters so URLs stay canonical/cacheable. */
export function buildProductListQuery(
  params: ProductListParams,
): URLSearchParams {
  const qs = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  if (params.search) qs.set("search", params.search);
  if (params.status) qs.set("status", params.status);
  if (params.categoryId) qs.set("categoryId", params.categoryId);
  if (params.brandId) qs.set("brandId", params.brandId);
  if (params.tagId) qs.set("tagId", params.tagId);
  if (params.stock) qs.set("stock", params.stock);
  if (params.source) qs.set("source", params.source);
  if (params.sort) qs.set("sort", params.sort);
  if (params.dir) qs.set("dir", params.dir);
  return qs;
}

// ---------------------------------------------------------------------------
// Wire reconcile (Task 1 Step 1): the shipped Plan A list serializer returns
// each product with `categoryLinks` ({categoryId,name,slug,isPrimary}[]) and
// `tagIds` (string[]) and does NOT emit a product-level `priceRange`. We map
// that wire shape onto the AdminProduct contract HERE (and only here) so every
// component/test sees the canonical field names. A product-level `priceRange` is
// NOT emitted by the shipped serializers, so it maps to null; the displayed range
// is resolved from the active variants' server-computed `effectivePrice`
// (`displayPriceRange`) — a selection of server strings, never client arithmetic.
// ---------------------------------------------------------------------------

interface WireCategoryLink {
  categoryId: string;
  name: string;
  slug: string;
  isPrimary: boolean;
}

interface WireProduct
  extends Omit<AdminProduct, "categories" | "tags" | "priceRange"> {
  categoryLinks?: WireCategoryLink[];
  tagIds?: string[];
  priceRange?: { min: string; max: string } | null;
}

interface WireListResponse {
  items: WireProduct[];
  total: number;
  page: number;
  pageSize: number;
}

function toAdminProduct(wire: WireProduct): AdminProduct {
  const { categoryLinks, tagIds, priceRange, ...rest } = wire;
  return {
    ...rest,
    categories: (categoryLinks ?? []).map((c) => ({
      id: c.categoryId,
      name: c.name,
      isPrimary: c.isPrimary,
    })),
    // The list payload ships only tag ids (no names); the id doubles as the
    // label here — Task 1 never renders list tags, and the editor loads names
    // via the taxonomy list.
    tags: (tagIds ?? []).map((id) => ({ id, name: id })),
    priceRange: priceRange ?? null,
  };
}

export function listProducts(
  params: ProductListParams,
): Promise<ProductListResponse> {
  return apiFetch<WireListResponse>(
    `/api/admin/products?${buildProductListQuery(params)}`,
  ).then((res) => ({ ...res, items: res.items.map(toAdminProduct) }));
}

/**
 * "12.34" → 1234 integer cents via string parsing — comparison helper ONLY
 * (iron rule 5: the UI never computes money; the server owns all arithmetic).
 */
export function moneyCents(value: string): number | null {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const whole = Number.parseInt(match[1]!, 10);
  const frac = match[2] ?? "";
  const cents =
    frac.length === 0
      ? 0
      : frac.length === 1
        ? Number.parseInt(frac, 10) * 10
        : Number.parseInt(frac, 10);
  return whole * 100 + cents;
}

/**
 * Displayed price range for the list/detail row. Plan A canonical §6 (§2/§7):
 * each active variant's `effectivePrice` is SERVER-computed at read time (the
 * effective-now unit price) and shipped verbatim. The shown range is the min/max
 * of those server strings across ACTIVE, priced variants — this is a SELECTION
 * (compare two server-formatted strings, return the untouched winners), never
 * arithmetic, and never a fallback to the stored price_min/max (filter-only).
 * When the server ships a product-level `priceRange` (currently it does not),
 * it takes precedence and is rendered verbatim.
 * `onSale` folds the server per-variant `onSale` flags over ACTIVE variants
 * (a boolean OR — not money math).
 */
export function displayPriceRange(product: AdminProduct): {
  min: string | null;
  max: string | null;
  onSale: boolean;
} {
  const onSale = product.variants.some((v) => v.active && v.onSale);
  if (product.priceRange) {
    return { min: product.priceRange.min, max: product.priceRange.max, onSale };
  }
  // Select the extremes of the server-computed effective prices over active,
  // priced variants — no arithmetic; the chosen strings are returned untouched.
  let min: string | null = null;
  let max: string | null = null;
  let minCents = Number.POSITIVE_INFINITY;
  let maxCents = Number.NEGATIVE_INFINITY;
  for (const v of product.variants) {
    if (!v.active || v.effectivePrice == null) continue;
    const cents = moneyCents(v.effectivePrice);
    if (cents == null) continue;
    if (cents < minCents) {
      minCents = cents;
      min = v.effectivePrice;
    }
    if (cents > maxCents) {
      maxCents = cents;
      max = v.effectivePrice;
    }
  }
  return { min, max, onSale };
}

/** Aggregate stock across active variants (plain integer math — not money). */
export function stockSummary(product: AdminProduct): {
  label: string;
  tone: "ok" | "out" | "muted";
} {
  let tracked = false;
  let total = 0;
  let anyIn = false;
  for (const variant of product.variants) {
    if (!variant.active) continue;
    if (variant.stockQty != null) {
      tracked = true;
      total += variant.stockQty;
    }
    if (variant.stockStatus === "in_stock") anyIn = true;
  }
  if (tracked) {
    return total > 0
      ? { label: `${total} in stock`, tone: "ok" }
      : { label: "Out of stock", tone: "out" };
  }
  if (anyIn) return { label: "In stock", tone: "ok" };
  const anyOut = product.variants.some(
    (v) => v.active && v.stockStatus === "out_of_stock",
  );
  return anyOut
    ? { label: "Out of stock", tone: "out" }
    : { label: "Not tracked", tone: "muted" };
}

export const SOURCE_LABELS: Record<string, string> = {
  manual: "Manual",
  woocommerce: "WooCommerce",
  shopify: "Shopify",
  cscart: "CS-Cart",
};

export const STATUS_OPTIONS: ReadonlyArray<{
  value: ProductStatus;
  label: string;
}> = [
  { value: "draft", label: "Draft" },
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
];

/** Status change (bulk + archive dialog). PATCH keeps `active` in sync server-side (§1). */
export function setProductStatus(
  id: string,
  status: ProductStatus,
): Promise<AdminProduct> {
  return updateProduct(id, { status } as UpdateProductInput);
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
  { key: "category", label: "Category path (Parent > Child)", required: false },
  { key: "tags", label: "Tags (; separated)", required: false },
  { key: "stock_qty", label: "Stock quantity", required: false },
  { key: "image_url", label: "Image URL", required: false },
  { key: "barcode", label: "Barcode / GTIN", required: false },
  // Explicit-unit contract (§6): integer grams / millimeters, NO conversion —
  // a non-integer or negative value is a per-row import error.
  { key: "weight_g", label: "Weight (g, integer)", required: false },
  { key: "length_mm", label: "Length (mm, integer)", required: false },
  { key: "width_mm", label: "Width (mm, integer)", required: false },
  { key: "height_mm", label: "Height (mm, integer)", required: false },
  { key: "sale_price", label: "Sale price", required: false },
  { key: "sale_starts_at", label: "Sale starts (ISO 8601)", required: false },
  { key: "sale_ends_at", label: "Sale ends (ISO 8601)", required: false },
  { key: "status", label: "Status (draft/active/archived)", required: false },
  { key: "min_order_qty", label: "Min order qty", required: false },
  { key: "max_order_qty", label: "Max order qty", required: false },
  { key: "qty_step", label: "Qty step", required: false },
] as const;

export type CsvField = (typeof CSV_FIELDS)[number]["key"];

// Compile-time belt: every CSV_FIELDS key must exist on the core mapping
// schema — a typo here fails typecheck, not an import at 2am.
type _CsvKeysKnown = Exclude<CsvField, keyof ProductCsvMapping> extends never
  ? true
  : ["CSV_FIELDS key missing from core productCsvMappingSchema", Exclude<CsvField, keyof ProductCsvMapping>];
const _csvKeysKnown: _CsvKeysKnown = true;
void _csvKeysKnown;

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
  categorypath: "category",
  tags: "tags",
  tag: "tags",
  stock: "stock_qty",
  qty: "stock_qty",
  quantity: "stock_qty",
  stockqty: "stock_qty",
  instock: "stock_qty",
  image: "image_url",
  imageurl: "image_url",
  img: "image_url",
  picture: "image_url",
  barcode: "barcode",
  gtin: "barcode",
  ean: "barcode",
  upc: "barcode",
  globaluniqueid: "barcode",
  // Unit-explicit ONLY — a bare "weight"/"length" header is deliberately NOT
  // guessed: chaty does no unit conversion, so mapping an unknown-unit column
  // silently would corrupt data. The merchant must map it consciously.
  weightg: "weight_g",
  lengthmm: "length_mm",
  widthmm: "width_mm",
  heightmm: "height_mm",
  saleprice: "sale_price",
  specialprice: "sale_price",
  salestartsat: "sale_starts_at",
  dateonsalefrom: "sale_starts_at",
  saleendsat: "sale_ends_at",
  dateonsaleto: "sale_ends_at",
  status: "status",
  minorderqty: "min_order_qty",
  maxorderqty: "max_order_qty",
  qtystep: "qty_step",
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

/** Single product for the editor (route exists on disk — 404 → ApiError). */
export function getProductById(id: string): Promise<AdminProduct> {
  return apiFetch<AdminProduct>(
    `/api/admin/products/${encodeURIComponent(id)}`,
  );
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
