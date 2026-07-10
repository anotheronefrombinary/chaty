/**
 * Shopify Admin GraphQL API wire types + the tenant credential schema (§11.2).
 *
 * These interfaces describe ONLY the fields this adapter selects from the
 * `products` / `product` / `shop` GraphQL queries (see client.ts). Everything is
 * optional/loose because a live shop returns far more than we map — §11.2 is
 * "nearly 1:1", so we pick the specified fields and defensively ignore the rest.
 *
 * Verified against the Shopify GraphQL Admin API 2026-01 docs
 * (shopify.dev/docs/api/admin-graphql/2026-01) via context7 on 2026-07-11:
 * ProductConnection cursor pagination, Product.hasOnlyDefaultVariant,
 * ProductVariant.{price,compareAtPrice,inventoryQuantity,availableForSale,
 * selectedOptions}, ProductOption.optionValues, Metafield.{namespace,key,value,
 * type}, and Shop.currencyCode.
 */
import { z } from "zod";

/** `{ name, value }` — one SelectedOption on a variant (the resolved option). */
export interface ShopifySelectedOption {
  name?: string;
  value?: string;
}

/** An Image node — we read only `url`. */
export interface ShopifyImage {
  url?: string | null;
}

/** One ProductVariant node. `price`/`compareAtPrice` are Money scalars (decimal strings in the shop currency). */
export interface ShopifyVariantNode {
  id: string;
  sku?: string | null;
  title?: string | null;
  price?: string | null;
  compareAtPrice?: string | null;
  inventoryQuantity?: number | null;
  availableForSale?: boolean | null;
  selectedOptions?: ShopifySelectedOption[];
  image?: ShopifyImage | null;
}

/** A relay edge. */
export interface ShopifyEdge<T> {
  cursor?: string;
  node: T;
}

/** Relay pageInfo. */
export interface ShopifyPageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

/** A relay connection. */
export interface ShopifyConnection<T> {
  edges?: ShopifyEdge<T>[];
  pageInfo?: ShopifyPageInfo;
}

/** A ProductOptionValue — we read only `name`. */
export interface ShopifyOptionValue {
  name?: string;
}

/** A ProductOption ([{name, optionValues:[{name}]}]). */
export interface ShopifyOption {
  name?: string;
  optionValues?: ShopifyOptionValue[];
}

/** A Metafield node — namespace/key identify it, type gates how we read value. */
export interface ShopifyMetafieldNode {
  namespace?: string;
  key?: string;
  value?: string | null;
  type?: string;
}

/** A Product node from the `products` connection. */
export interface ShopifyProductNode {
  id: string;
  title?: string | null;
  /** plain-text (HTML-stripped) description. */
  description?: string | null;
  handle?: string | null;
  productType?: string | null;
  vendor?: string | null;
  /** ACTIVE | ARCHIVED | DRAFT — we only sync ACTIVE. */
  status?: string;
  onlineStoreUrl?: string | null;
  /** true = a single variant with the default option (Title/Default Title). */
  hasOnlyDefaultVariant?: boolean;
  featuredImage?: ShopifyImage | null;
  /** standard-taxonomy category (preferred over productType for `category`). */
  category?: { name?: string } | null;
  options?: ShopifyOption[];
  metafields?: ShopifyConnection<ShopifyMetafieldNode>;
  variants?: ShopifyConnection<ShopifyVariantNode>;
}

/** A product with its variant edges fully paginated (the client's fetch unit). */
export interface ShopifyFetchedProduct {
  product: ShopifyProductNode;
  variants: ShopifyVariantNode[];
}

/**
 * The credential object a tenant supplies. `shop` is the store domain
 * ("acme.myshopify.com" or just "acme"); `accessToken` is an Admin API access
 * token (a custom-app `shpat_…` token or an OAuth token with `read_products`).
 * `apiVersion` optionally overrides the pinned version. Stored AES-256-GCM
 * encrypted in catalog_connections.credentials (§14.6); decrypted by
 * resolveCatalogConnection before it reaches the adapter. Invalid creds are a
 * clear failed-connection (the adapter throws), never a crash.
 */
export const shopifyCredentialsSchema = z.object({
  shop: z.string().trim().min(1),
  accessToken: z.string().trim().min(1),
  apiVersion: z.string().trim().min(1).optional(),
});

export type ShopifyCredentials = z.infer<typeof shopifyCredentialsSchema>;
