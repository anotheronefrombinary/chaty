/**
 * Shared catalog normalization helpers (§11.2) — the canonical forms EVERY
 * concrete adapter reuses so a WooCommerce `{"Material":"Leather"}` and a
 * model-supplied `{"material":"leather"}` match under jsonb `@>` containment.
 *
 * Attribute/option_values key+value lowercasing is the SAME logic the product
 * service already enforces (products/normalize.ts) — we reuse it rather than
 * re-implement, and add the pieces sync needs: store-currency normalization and
 * the NormalizedProduct → createProduct/updateProduct input mappers.
 */
import {
  normalizeAttributes,
  normalizeOptionValues,
  normalizeOptions,
} from "../products/normalize";
import type { CatalogPlatform, NormalizedProduct, NormalizedVariant } from "./types";

// Re-export the reused primitives under catalog-scoped names so adapters import
// the whole normalization surface from "@chaty/core" without reaching into the
// products module (and without colliding with the products barrel exports).
export {
  normalizeAttributes as normalizeCatalogAttributes,
  normalizeOptionValues as normalizeCatalogOptionValues,
  normalizeOptions as normalizeCatalogOptions,
} from "../products/normalize";

/**
 * Normalize a store currency to canonical ISO-4217 uppercase (§11.2 — nothing
 * silently becomes USD, so an unrecognized value returns null and the caller
 * marks the connection rather than guessing).
 */
export function normalizeStoreCurrency(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** Map one normalized variant to the product service's variantInput shape. */
function toVariantInput(v: NormalizedVariant, simple: boolean): Record<string, unknown> {
  return {
    ...(v.sku != null ? { sku: v.sku } : {}),
    // Simple products carry no option values; the service rejects any on a
    // simple default variant, so drop them here defensively.
    ...(simple ? {} : { optionValues: normalizeOptionValues(v.optionValues) }),
    price: v.price,
    ...(v.compareAtPrice != null ? { compareAtPrice: v.compareAtPrice } : {}),
    ...(v.stockStatus !== undefined ? { stockStatus: v.stockStatus } : {}),
    ...(v.stockQty != null ? { stockQty: v.stockQty } : {}),
    ...(v.imageUrl != null ? { imageUrl: v.imageUrl } : {}),
    ...(v.externalId != null ? { externalId: v.externalId } : {}),
  };
}

/** Common product fields shared by the create and update mappers. */
function commonProductFields(np: NormalizedProduct): Record<string, unknown> {
  return {
    name: np.name,
    ...(np.description != null ? { description: np.description } : {}),
    ...(np.brand != null ? { brand: np.brand } : {}),
    ...(np.category != null ? { category: np.category } : {}),
    ...(np.options ? { options: normalizeOptions(np.options) } : {}),
    ...(np.attributes ? { attributes: normalizeAttributes(np.attributes) } : {}),
    ...(np.imageUrl != null ? { imageUrl: np.imageUrl } : {}),
    ...(np.url != null ? { url: np.url } : {}),
  };
}

/**
 * NormalizedProduct → createProductInputSchema input. `source` is the platform
 * so the upsert key (tenant_id, source, external_id) is stable; `externalId`
 * pins the row. The product service re-validates + re-normalizes (idempotent).
 */
export function toCreateProductInput(
  np: NormalizedProduct,
  platform: CatalogPlatform,
): Record<string, unknown> {
  const simple = np.productType === "simple";
  return {
    ...commonProductFields(np),
    productType: np.productType,
    active: true,
    source: platform,
    externalId: np.externalId,
    variants: np.variants.map((v) => toVariantInput(v, simple)),
  };
}

/**
 * NormalizedProduct → updateProductInputSchema patch. `variants` is the
 * authoritative full replacement set (matched to existing rows by external_id,
 * then option signature — upsert-in-place, ids preserved). productType/source/
 * externalId are identity and intentionally NOT patched (changing external_id
 * would break the match that found this row).
 */
export function toUpdateProductInput(
  np: NormalizedProduct,
  productType: "simple" | "variable",
): Record<string, unknown> {
  const simple = productType === "simple";
  return {
    ...commonProductFields(np),
    active: true,
    variants: np.variants.map((v) => toVariantInput(v, simple)),
  };
}
