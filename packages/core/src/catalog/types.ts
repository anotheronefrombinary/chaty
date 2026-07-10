/**
 * SPEC §11.2 — catalog sync abstraction.
 *
 * A per-platform adapter fetches a store's products and normalizes them into
 * NormalizedProduct[]; the sync dispatcher (sync.ts) upserts each through the
 * EXISTING createProduct/updateProduct service by (tenant_id, source,
 * external_id) and runs mark-and-sweep. This file is the contract the concrete
 * adapters (WooCommerce → Shopify → CS-Cart) build against — NONE is
 * implemented here (only the interfaces + a mock).
 */
import { z } from "zod";

/** The three §11.2 catalog platforms. `platform` doubles as products.source. */
export const CATALOG_PLATFORMS = ["woocommerce", "shopify", "cscart"] as const;
export type CatalogPlatform = (typeof CATALOG_PLATFORMS)[number];
export const catalogPlatformSchema = z.enum(CATALOG_PLATFORMS);

/** in_stock | out_of_stock | unknown (mirrors product_variants.stock_status). */
export type NormalizedStockStatus = "in_stock" | "out_of_stock" | "unknown";

/**
 * One normalized variant. `price`/`compareAtPrice` are numeric(12,2) STRINGS —
 * never floats (money rule). option_values keys+values are lowercased by the
 * shared normalizer (§11.2) before they reach the DB.
 */
export interface NormalizedVariant {
  /** the platform's variant id — the per-variant upsert key (variants_external_idx) */
  externalId?: string | null;
  sku?: string | null;
  /** {"size":"m","color":"red"} — {} for a simple product's default variant */
  optionValues?: Record<string, string>;
  /** money string, e.g. "49.90" */
  price: string;
  /** pre-sale price when discounted (compare_at_price) */
  compareAtPrice?: string | null;
  stockStatus?: NormalizedStockStatus;
  stockQty?: number | null;
  imageUrl?: string | null;
}

/**
 * One normalized product. `externalId` is the platform product id — the upsert
 * key (products_external_idx on tenant_id, source, external_id). A `simple`
 * product carries exactly one variant with empty option_values; a `variable`
 * one has ≥1 variant each with option_values.
 */
export interface NormalizedProduct {
  externalId: string;
  name: string;
  description?: string | null;
  brand?: string | null;
  category?: string | null;
  productType: "simple" | "variable";
  /** display options, e.g. [{name:"Size", values:["S","M"]}] */
  options?: { name: string; values: string[] }[];
  /** descriptive/custom fields — keys+values lowercased by the shared normalizer */
  attributes?: Record<string, string>;
  imageUrl?: string | null;
  url?: string | null;
  /**
   * The store currency for this row (§11.2). The adapter fetches it once per
   * sync; the dispatcher stamps catalog_connections.currency from it. (NOTE: the
   * per-product currency override on createProduct/updateProduct is a flagged
   * follow-up — until it lands the service stamps the tenant default; see
   * sync.ts.)
   */
  currency?: string | null;
  variants: NormalizedVariant[];
}

/**
 * A resolved catalog connection with DECRYPTED credentials (§14.6). The row
 * stores the AES-GCM ciphertext; resolveCatalogConnection decrypts it here.
 */
export interface CatalogConnection {
  id: string;
  tenantId: string;
  platform: CatalogPlatform;
  /** store currency stamped by the last sync; null pre-first-sync */
  currency: string | null;
  /** active | disabled | failed */
  status: string;
  /** DECRYPTED credential object (consumer key/secret, OAuth token, admin API key) */
  credentials: Record<string, unknown>;
}

/** Minimal injectable fetch (adapters make live HTTP; tests inject a fake). */
export type CatalogFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string>; json?: () => Promise<unknown> }>;

/** One structured sync-log line (append to the per-connection sync log). */
export interface CatalogSyncLogRecord {
  event: string;
  [key: string]: unknown;
}

/** Context handed to an adapter's fetchProducts. */
export interface CatalogFetchContext {
  connection: CatalogConnection;
  /** the connection's known store currency (may be null → adapter fetches it) */
  currency: string | null;
  /** injectable HTTP for the adapter */
  fetchImpl?: CatalogFetchLike;
  /** structured logger (unmapped structures, warnings) — never logs secrets */
  logger?: (record: CatalogSyncLogRecord) => void;
}

/**
 * The registry interface concrete catalog adapters implement (§11.2). Live HTTP
 * goes through fetchProducts (ctx.fetchImpl), so it is credential-gated and
 * mockable end to end.
 */
export interface CatalogAdapter {
  platform: CatalogPlatform;
  fetchProducts(
    creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedProduct[]>;
}

/** Result of one syncCatalog run — powers the per-connection sync log ("deactivated N"). */
export interface SyncResult {
  status: "synced" | "failed" | "skipped" | "not_found";
  /** why, when not 'synced' (no_adapter | disabled | empty_feed | fetch_error | wipeout_guard | upsert_errors) */
  reason?: string;
  fetched: number;
  created: number;
  updated: number;
  deactivated: number;
  /** non-fatal per-product issues (unmapped structures, bad rows) */
  warnings: string[];
}
