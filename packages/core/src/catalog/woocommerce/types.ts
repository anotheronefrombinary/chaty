/**
 * WooCommerce REST API v3 wire types + the tenant credential schema (§11.2).
 *
 * These interfaces describe ONLY the fields this adapter reads from
 * `GET /wp-json/wc/v3/products`, `/products/{id}/variations`, and
 * `/settings/general`. Everything is optional/loose because a live WordPress
 * store (plugins, versions, custom fields) returns far more than we map — we
 * pick what §11.2 specifies and defensively ignore the rest.
 *
 * Verified against the WooCommerce REST API v3 docs
 * (woocommerce/woocommerce-rest-api-docs) via context7 on 2026-07-11.
 */
import { z } from "zod";

/** One image object (`images[]` on a product, `image` on a variation). */
export interface WooImage {
  id?: number;
  src?: string;
  name?: string;
  alt?: string;
  /** 0 means the featured image. */
  position?: number;
}

/**
 * A product category term (`categories[]` on a product; a row from
 * `GET /products/categories`). `parent` (0 = root) wires the tree.
 */
export interface WooCategory {
  id?: number;
  name?: string;
  slug?: string;
  parent?: number;
}

/** A product tag term (`tags[]` on a product; a row from `GET /products/tags`). */
export interface WooTag {
  id?: number;
  name?: string;
  slug?: string;
}

/** A native product brand term (`brands[]`, WooCommerce 9.6+ / Brands plugin). */
export interface WooBrand {
  id?: number;
  name?: string;
  slug?: string;
}

/** One row of `GET /settings/{group}` (e.g. `/settings/products`). */
export interface WooSettingsRow {
  id?: string;
  value?: unknown;
  default?: unknown;
}

/** Physical dimensions object on a product/variation (`dimensions`). */
export interface WooDimensions {
  length?: string;
  width?: string;
  height?: string;
}

/**
 * A product-level attribute. `variation:true` flags an attribute that drives
 * variations (→ our product `options`); `variation:false` is a descriptive
 * attribute (→ our `attributes`). `options` lists the attribute's term names.
 */
export interface WooProductAttribute {
  id?: number;
  name?: string;
  position?: number;
  visible?: boolean;
  variation?: boolean;
  options?: string[];
}

/** A meta_data row. `value` is arbitrary JSON; we only map string/number/bool. */
export interface WooMetaData {
  id?: number;
  key?: string;
  value?: unknown;
}

/** A product from `GET /wp-json/wc/v3/products`. */
export interface WooProduct {
  id: number;
  name?: string;
  /** simple | variable | grouped | external (and plugin types we skip). */
  type?: string;
  /** publish | draft | pending | private — we only sync `publish`. */
  status?: string;
  description?: string;
  short_description?: string;
  permalink?: string;
  sku?: string;
  price?: string;
  regular_price?: string;
  sale_price?: string;
  on_sale?: boolean;
  /** sale window (local store time, `*_gmt` companions are UTC without a zone). */
  date_on_sale_from?: string | null;
  date_on_sale_from_gmt?: string | null;
  date_on_sale_to?: string | null;
  date_on_sale_to_gmt?: string | null;
  stock_quantity?: number | null;
  /** instock | outofstock | onbackorder. */
  stock_status?: string;
  /** "no" | "notify" | "yes" — backorder behaviour. */
  backorders?: string;
  slug?: string;
  weight?: string;
  dimensions?: WooDimensions;
  /** the store's barcode field (WooCommerce 9.2+). */
  global_unique_id?: string;
  average_rating?: string;
  rating_count?: number;
  sold_individually?: boolean;
  /** external/affiliate product target + button label. */
  external_url?: string;
  button_text?: string;
  upsell_ids?: number[];
  cross_sell_ids?: number[];
  /** grouped product's child product ids. */
  grouped_products?: number[];
  categories?: WooCategory[];
  tags?: WooTag[];
  brands?: WooBrand[];
  images?: WooImage[];
  attributes?: WooProductAttribute[];
  meta_data?: WooMetaData[];
  /** variation ids (present on variable products). */
  variations?: number[];
}

/** One `{name, option}` pair on a variation (the resolved attribute value). */
export interface WooVariationAttribute {
  id?: number;
  name?: string;
  option?: string;
}

/** A variation from `GET /wp-json/wc/v3/products/{id}/variations`. */
export interface WooVariation {
  id: number;
  sku?: string;
  status?: string;
  price?: string;
  regular_price?: string;
  sale_price?: string;
  date_on_sale_from?: string | null;
  date_on_sale_from_gmt?: string | null;
  date_on_sale_to?: string | null;
  date_on_sale_to_gmt?: string | null;
  stock_quantity?: number | null;
  stock_status?: string;
  backorders?: string;
  weight?: string;
  dimensions?: WooDimensions;
  global_unique_id?: string;
  image?: WooImage;
  attributes?: WooVariationAttribute[];
}

/**
 * The credential object a tenant supplies (generated in WP admin → WooCommerce →
 * Advanced → REST API). Stored AES-256-GCM-encrypted in
 * catalog_connections.credentials (§14.6); decrypted by resolveCatalogConnection
 * before it reaches the adapter. Invalid creds are a clear failed-connection
 * (the adapter throws, the dispatcher marks the connection `failed`), never a
 * crash.
 */
export const wooCredentialsSchema = z.object({
  consumerKey: z.string().trim().min(1),
  consumerSecret: z.string().trim().min(1),
  /** Store root, e.g. "https://shop.example.com" (http/https validated in buildBaseUrl). */
  storeUrl: z.string().trim().min(1),
});

export type WooCredentials = z.infer<typeof wooCredentialsSchema>;
