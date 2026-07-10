/**
 * CS-Cart REST API wire types + the tenant credential schema (§11.2).
 *
 * CS-Cart is "the messiest of the three" (§11.2): fields are frequently
 * string-or-number, list endpoints wrap results in an entity-keyed envelope, and
 * there are TWO independent variant mechanisms (option combinations vs. product-
 * variation groups). Every interface here is loose on purpose — the adapter
 * coerces and LOGS anything it cannot map rather than guessing.
 *
 * Verified against the CS-Cart REST API docs (docs.cs-cart.com — products,
 * options, combinations, product_variations, product_features) on 2026-07-11.
 */
import { z } from "zod";

/** CS-Cart returns numeric ids/quantities as either numbers or strings. */
export type CsCartScalar = string | number;

/** `main_pair` image object → we read `detailed.image_path` (full URL), then `icon`. */
export interface CsCartImagePair {
  detailed?: { image_path?: string } | null;
  icon?: { image_path?: string } | null;
}

/** One feature value entry inside `variants` (select/multi features). */
export interface CsCartFeatureVariant {
  variant_id?: CsCartScalar;
  variant?: string;
}

/**
 * One product feature (embedded in `product_features`, keyed by feature id).
 * feature_type: C single-checkbox, M multi-checkbox, S select-text, N select-
 * number, E brand/extended, T text, O number, D date, G group.
 */
export interface CsCartFeature {
  feature_id?: CsCartScalar;
  feature_type?: string;
  /** the feature's display name. */
  description?: string;
  value?: CsCartScalar;
  value_int?: CsCartScalar;
  /** selected variant id (select/brand features). */
  variant_id?: CsCartScalar;
  /** selected variant display name (select/brand features). */
  variant?: string;
  /** available/selected variants — a map keyed by variant id, or an array. */
  variants?: Record<string, CsCartFeatureVariant> | CsCartFeatureVariant[];
}

/** One option variant (a selectable value of a product option). */
export interface CsCartOptionVariant {
  variant_id?: CsCartScalar;
  variant_name?: string;
  modifier?: CsCartScalar;
  /** A absolute, P percentage. */
  modifier_type?: string;
}

/**
 * One product option. option_type: S select, R radiogroup, C checkbox, I text,
 * T textarea, F file. `inventory` (Y/N) flags an option that participates in
 * combination-based stock tracking. `variants` may arrive as an array or an
 * object keyed by variant id.
 */
export interface CsCartOption {
  option_id?: CsCartScalar;
  option_name?: string;
  option_type?: string;
  inventory?: string;
  variants?: CsCartOptionVariant[] | Record<string, CsCartOptionVariant>;
}

/** One inventory combination = one purchasable variant of a product. */
export interface CsCartCombination {
  combination_hash?: CsCartScalar;
  /** { option_id: variant_id } — the selected variant per option. */
  combination?: Record<string, CsCartScalar>;
  product_code?: string;
  amount?: CsCartScalar;
  product_id?: CsCartScalar;
}

/** A product from `/api/products` (list) or `/api/products/:id` (detail). */
export interface CsCartProduct {
  product_id: CsCartScalar;
  /** the product name. */
  product?: string;
  product_code?: string;
  full_description?: string;
  short_description?: string;
  price?: CsCartScalar;
  /** MSRP / struck-through original (→ compare_at_price when above price). */
  list_price?: CsCartScalar;
  amount?: CsCartScalar;
  /** B/O tracked, D not tracked. */
  tracking?: string;
  /** A active, D disabled, H hidden. */
  status?: string;
  /** sometimes a category name string on the list; ids otherwise. */
  category?: string;
  main_category?: CsCartScalar;
  main_pair?: CsCartImagePair | null;
  /** Y/N — whether the product has options (→ maybe combinations). */
  has_options?: string;
  product_features?: Record<string, CsCartFeature>;
  product_options?: CsCartOption[];
  /** product-variation add-on: the group this product belongs to (0/""/undefined = none). */
  variation_group_id?: CsCartScalar;
  variation_parent_product_id?: CsCartScalar;
  /** feature ids that define the variation group — array or comma string. */
  variation_feature_ids?: CsCartScalar[] | string;
}

/**
 * The credential object a tenant supplies (an admin account email + its API key
 * from CS-Cart admin → Administration → API access). Stored AES-256-GCM
 * encrypted in catalog_connections.credentials (§14.6); decrypted by
 * resolveCatalogConnection before it reaches the adapter. Invalid creds are a
 * clear failed-connection (the adapter throws), never a crash.
 */
export const cscartCredentialsSchema = z.object({
  adminEmail: z.string().trim().min(1),
  apiKey: z.string().trim().min(1),
  /** Store root, e.g. "https://shop.example.com" (http/https validated in buildApiBase). */
  storeUrl: z.string().trim().min(1),
});

export type CsCartCredentials = z.infer<typeof cscartCredentialsSchema>;
