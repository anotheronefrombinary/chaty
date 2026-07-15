/**
 * The one form model behind /products/new and /products/[id] (SPEC v1.3 §7).
 * Field-level UX validation lives here; the shared @chaty/core input schemas
 * run again on the built payload server-side. Currency is deliberately
 * absent — the service stamps the workspace/store currency (§1/§3), and tier
 * currency is stamped from the variant (§1) so tier rows are {minQty,
 * unitPrice} only.
 *
 * Save contract (§6): POST /api/admin/products takes the pre-v1.3 basics;
 * PATCH takes everything. Create mode therefore POSTs the basics, then
 * immediately PATCHes the v1.3 surface (create-then-patch composite —
 * see ProductEditor.save).
 */
import { z } from "zod";

// Relative (not "@/lib/format"): the colocated vitest suite runs with the bare
// vitest config (no tsconfig-paths alias), and this module is loaded at runtime
// by form-model.test.ts — the "@/" alias resolves for `next build` but not for
// vitest, so this sibling import keeps the pure-logic tests runnable (same
// idiom as lib/products.ts's relative "./api").
import { isoFromLocalInput, localInputFromIso } from "../../../lib/format";
import type {
  CreateProductInput,
  UpdateProductInput,
} from "@chaty/core/products";
import type { AdminProduct } from "@/lib/products";
import { comboKey } from "./variants-model";

export const PRICE_RE = /^\d{1,10}(\.\d{1,2})?$/;
export const INT_RE = /^\d*$/;

const priceField = z.string().trim();
const intField = z.string().trim().regex(INT_RE, { error: "Whole number" });
const optionalPrice = priceField.refine(
  (v) => v === "" || PRICE_RE.test(v),
  { error: "Enter a price like 49.90" },
);

const tierRowSchema = z.object({
  minQty: z
    .string()
    .trim()
    .regex(/^\d+$/, { error: "Whole number" })
    .refine((v) => Number.parseInt(v, 10) >= 1, { error: "Min qty is at least 1" }),
  unitPrice: z.string().trim().regex(PRICE_RE, { error: "Enter a price like 49.90" }),
});
export type EditorTierRow = z.infer<typeof tierRowSchema>;

const imageRowSchema = z.object({
  url: z.url({ error: "Enter a full URL" }),
  alt: z.string().max(300, { error: "Keep alt text under 300 characters" }),
  /** null = gallery image; a variant comboKey (or variant id) = that variant's image. */
  variantKey: z.string().nullable(),
});
export type EditorImageRow = z.infer<typeof imageRowSchema>;

const attributeRowSchema = z.object({
  key: z.string().trim().min(1, { error: "Name required" }).max(120, { error: "Too long" }),
  value: z.string().trim().min(1, { error: "Value required" }).max(1000, { error: "Too long" }),
});
export type EditorAttributeRow = z.infer<typeof attributeRowSchema>;

const variantRowSchema = z.object({
  id: z.string().optional(),
  comboKey: z.string(),
  optionValues: z.record(z.string(), z.string()),
  price: z.string(),
  salePrice: z.string(),
  saleStartsAt: z.string(), // datetime-local value ("" = unset)
  saleEndsAt: z.string(),
  sku: z.string().max(120, { error: "Keep SKUs under 120 characters" }),
  barcode: z.string().max(120, { error: "Too long" }),
  stockQty: intField,
  imageUrl: z.string(), // one of the gallery URLs or ""
  tiers: z.array(tierRowSchema).max(20, { error: "Up to 20 tiers" }),
});
export type EditorVariantRow = z.infer<typeof variantRowSchema>;

export const productEditorSchema = z
  .object({
    productType: z.enum(["simple", "variable", "external"]),
    /** Hidden: the simple/external product's variant row id ("" when new) — PATCH must target it, not replace it. */
    defaultVariantId: z.string(),
    name: z
      .string()
      .trim()
      .min(1, { error: "Name is required" })
      .max(500, { error: "Keep names under 500 characters" }),
    description: z.string().max(10_000, { error: "Too long (10000 max)" }),
    status: z.enum(["draft", "active", "archived"]),
    brandId: z.string(), // "" = none
    categoryIds: z.array(z.string()),
    primaryCategoryId: z.string(), // "" = none; must be ∈ categoryIds when set
    tagIds: z.array(z.string()),
    images: z.array(imageRowSchema).max(24, { error: "Up to 24 images" }),
    url: z.union([z.literal(""), z.url({ error: "Enter a full URL" })]),
    // Pricing (simple products; variable products price in the matrix)
    price: z.string(),
    compareAtPrice: optionalPrice,
    salePrice: optionalPrice,
    saleStartsAt: z.string(),
    saleEndsAt: z.string(),
    tiers: z.array(tierRowSchema).max(20, { error: "Up to 20 tiers" }),
    // Inventory
    sku: z.string().max(120, { error: "Keep SKUs under 120 characters" }),
    barcode: z.string().max(120, { error: "Too long" }),
    stockQty: intField,
    backorder: z.enum(["", "allow", "deny"]), // "" = inherit tenant default (NULL)
    soldIndividually: z.boolean(),
    minOrderQty: intField,
    maxOrderQty: intField,
    qtyStep: intField,
    // Shipping
    weightG: intField,
    lengthMm: intField,
    widthMm: intField,
    heightMm: intField,
    requiresShipping: z.boolean(),
    virtual: z.boolean(),
    // Variants (variable products)
    options: z
      .array(
        z.object({
          name: z.string().trim().min(1, { error: "Option name required" }).max(80, { error: "Too long" }),
          values: z.string().trim().min(1, { error: "Add at least one value" }),
        }),
      )
      .max(3, { error: "Up to 3 options" }),
    variants: z.array(variantRowSchema),
    // SEO
    slug: z
      .string()
      .trim()
      .max(200, { error: "Too long" })
      .refine((v) => v === "" || /^[a-z0-9]+(-[a-z0-9]+)*$/.test(v), {
        error: "Lowercase letters, digits and hyphens only",
      }),
    metaTitle: z.string().max(300, { error: "Too long" }),
    metaDescription: z.string().max(1000, { error: "Too long" }),
    // Attributes
    attributes: z.array(attributeRowSchema).max(40, { error: "Up to 40 attributes" }),
  })
  .superRefine((value, ctx) => {
    if (value.productType !== "variable") {
      if (!PRICE_RE.test(value.price)) {
        ctx.addIssue({ code: "custom", path: ["price"], message: "Enter a price like 49.90" });
      }
    } else {
      if (value.options.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["options"],
          message: "Variable products need at least one option (e.g. Size)",
        });
      }
      if (value.variants.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["variants"],
          message: "Add option values to generate variants",
        });
      }
      value.variants.forEach((variant, index) => {
        if (!PRICE_RE.test(variant.price)) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "price"],
            message: "Enter a price like 49.90",
          });
        }
        if (variant.salePrice !== "" && !PRICE_RE.test(variant.salePrice)) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "salePrice"],
            message: "Enter a price like 49.90",
          });
        }
      });
    }
    if (value.primaryCategoryId !== "" && !value.categoryIds.includes(value.primaryCategoryId)) {
      ctx.addIssue({
        code: "custom",
        path: ["primaryCategoryId"],
        message: "The primary category must be one of the selected categories",
      });
    }
    const minQ = value.minOrderQty === "" ? null : Number.parseInt(value.minOrderQty, 10);
    const maxQ = value.maxOrderQty === "" ? null : Number.parseInt(value.maxOrderQty, 10);
    if (minQ !== null && minQ < 1) {
      ctx.addIssue({ code: "custom", path: ["minOrderQty"], message: "At least 1" });
    }
    if (minQ !== null && maxQ !== null && maxQ < minQ) {
      ctx.addIssue({
        code: "custom",
        path: ["maxOrderQty"],
        message: "Max must be ≥ min",
      });
    }
    if (value.qtyStep !== "" && Number.parseInt(value.qtyStep, 10) < 1) {
      ctx.addIssue({ code: "custom", path: ["qtyStep"], message: "At least 1" });
    }
    if (
      value.saleStartsAt !== "" &&
      value.saleEndsAt !== "" &&
      value.saleEndsAt < value.saleStartsAt
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["saleEndsAt"],
        message: "Sale ends before it starts",
      });
    }
  });

export type ProductEditorValues = z.infer<typeof productEditorSchema>;

export function newProductValues(): ProductEditorValues {
  return {
    productType: "simple",
    defaultVariantId: "",
    name: "",
    description: "",
    status: "active",
    brandId: "",
    categoryIds: [],
    primaryCategoryId: "",
    tagIds: [],
    images: [],
    url: "",
    price: "",
    compareAtPrice: "",
    salePrice: "",
    saleStartsAt: "",
    saleEndsAt: "",
    tiers: [],
    sku: "",
    barcode: "",
    stockQty: "",
    backorder: "",
    soldIndividually: false,
    minOrderQty: "",
    maxOrderQty: "",
    qtyStep: "",
    weightG: "",
    lengthMm: "",
    widthMm: "",
    heightMm: "",
    requiresShipping: true,
    virtual: false,
    options: [],
    variants: [],
    slug: "",
    metaTitle: "",
    metaDescription: "",
    attributes: [],
  };
}

const str = (v: string | null | undefined): string => v ?? "";
const numStr = (v: number | null | undefined): string => (v == null ? "" : String(v));

export function valuesFromProduct(product: AdminProduct): ProductEditorValues {
  const base = newProductValues();
  const gallery = product.images
    .filter((img) => img.variantId === null)
    .sort((a, b) => a.position - b.position)
    .map((img) => ({ url: img.url, alt: str(img.alt), variantKey: null }));
  const variantImageByVariantId = new Map(
    product.images
      .filter((img) => img.variantId !== null)
      .map((img) => [img.variantId!, img.url]),
  );
  const defaultVariant = product.variants[0];

  const common: ProductEditorValues = {
    ...base,
    productType: product.productType,
    defaultVariantId:
      product.productType !== "variable" ? (defaultVariant?.id ?? "") : "",
    name: product.name,
    description: str(product.description),
    status: product.status,
    brandId: str(product.brandId),
    categoryIds: product.categories.map((c) => c.id),
    primaryCategoryId: product.categories.find((c) => c.isPrimary)?.id ?? "",
    tagIds: product.tags.map((t) => t.id),
    images: gallery,
    url: str(product.url),
    soldIndividually: product.soldIndividually,
    minOrderQty: numStr(product.minOrderQty),
    maxOrderQty: numStr(product.maxOrderQty),
    qtyStep: numStr(product.qtyStep),
    requiresShipping: product.requiresShipping,
    virtual: product.virtual,
    slug: str(product.slug),
    metaTitle: str(product.metaTitle),
    metaDescription: str(product.metaDescription),
    attributes: Object.entries(product.attributes).map(([key, value]) => ({ key, value })),
    // Card-level variant fields hydrate from the first variant (simple: THE
    // variant; variable: representative — the payload only applies them to
    // all variants when the merchant edits them, see PatchBuildOptions).
    backorder: defaultVariant?.backorderPolicy ?? "",
    weightG: numStr(defaultVariant?.weightG),
    lengthMm: numStr(defaultVariant?.lengthMm),
    widthMm: numStr(defaultVariant?.widthMm),
    heightMm: numStr(defaultVariant?.heightMm),
  };

  if (product.productType !== "variable") {
    return {
      ...common,
      price: str(defaultVariant?.price),
      compareAtPrice: str(defaultVariant?.compareAtPrice),
      salePrice: str(defaultVariant?.salePrice),
      saleStartsAt: localInputFromIso(defaultVariant?.saleStartsAt ?? null),
      saleEndsAt: localInputFromIso(defaultVariant?.saleEndsAt ?? null),
      tiers: (defaultVariant?.tiers ?? []).map((t) => ({
        minQty: String(t.minQty),
        unitPrice: t.unitPrice,
      })),
      sku: str(defaultVariant?.sku),
      barcode: str(defaultVariant?.barcode),
      stockQty: numStr(defaultVariant?.stockQty),
    };
  }

  return {
    ...common,
    options: (product.options ?? []).map((option) => ({
      name: option.name,
      values: option.values.join(", "),
    })),
    variants: product.variants
      .filter((variant) => variant.active)
      .map((variant) => ({
        id: variant.id,
        comboKey: comboKey(variant.optionValues),
        optionValues: variant.optionValues,
        price: variant.price,
        salePrice: str(variant.salePrice),
        saleStartsAt: localInputFromIso(variant.saleStartsAt),
        saleEndsAt: localInputFromIso(variant.saleEndsAt),
        sku: str(variant.sku),
        barcode: str(variant.barcode),
        stockQty: numStr(variant.stockQty),
        imageUrl: variantImageByVariantId.get(variant.id) ?? "",
        tiers: variant.tiers.map((t) => ({ minQty: String(t.minQty), unitPrice: t.unitPrice })),
      })),
  };
}

const emptyToNull = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};
const intOrNull = (value: string): number | null =>
  value.trim() === "" ? null : Number.parseInt(value, 10);

export interface PatchBuildOptions {
  /** Variable products: write card-level weight/dims onto EVERY variant (only when the merchant edited them — dirtyFields). */
  applyShippingToAllVariants: boolean;
  /** Same rule for the backorder select. */
  applyBackorderToAllVariants: boolean;
}

function buildVariantPayloads(
  values: ProductEditorValues,
  opts: PatchBuildOptions,
): NonNullable<UpdateProductInput["variants"]> {
  const shipping = {
    weightG: intOrNull(values.weightG),
    lengthMm: intOrNull(values.lengthMm),
    widthMm: intOrNull(values.widthMm),
    heightMm: intOrNull(values.heightMm),
  };
  const backorderPolicy = values.backorder === "" ? null : values.backorder;
  const tiersOf = (tiers: EditorTierRow[]) =>
    tiers.map((t) => ({ minQty: Number.parseInt(t.minQty, 10), unitPrice: t.unitPrice.trim() }));

  if (values.productType !== "variable") {
    return [
      {
        // RECONCILE: field names against the shipped variant input schema.
        ...(values.defaultVariantId ? { id: values.defaultVariantId } : {}),
        price: values.price.trim(),
        compareAtPrice: emptyToNull(values.compareAtPrice),
        salePrice: emptyToNull(values.salePrice),
        saleStartsAt: isoFromLocalInput(values.saleStartsAt),
        saleEndsAt: isoFromLocalInput(values.saleEndsAt),
        sku: emptyToNull(values.sku),
        barcode: emptyToNull(values.barcode),
        stockQty: intOrNull(values.stockQty),
        backorderPolicy,
        ...shipping,
        tiers: tiersOf(values.tiers),
      },
    ];
  }
  return values.variants.map((variant) => ({
    ...(variant.id ? { id: variant.id } : {}),
    optionValues: variant.optionValues,
    price: variant.price.trim(),
    salePrice: emptyToNull(variant.salePrice),
    saleStartsAt: isoFromLocalInput(variant.saleStartsAt),
    saleEndsAt: isoFromLocalInput(variant.saleEndsAt),
    sku: emptyToNull(variant.sku),
    barcode: emptyToNull(variant.barcode),
    stockQty: intOrNull(variant.stockQty),
    ...(opts.applyBackorderToAllVariants ? { backorderPolicy } : {}),
    ...(opts.applyShippingToAllVariants ? shipping : {}),
    tiers: tiersOf(variant.tiers),
  }));
}

/** POST body — the pre-v1.3 basics ONLY (§6 extends PATCH, not POST). */
export function buildCreatePayload(values: ProductEditorValues): CreateProductInput {
  return {
    name: values.name.trim(),
    productType: values.productType === "variable" ? "variable" : "simple",
    description: values.description,
    url: emptyToNull(values.url),
    ...(values.productType === "variable"
      ? {
          options: values.options.map((o) => ({
            name: o.name.trim(),
            values: o.values.split(",").map((v) => v.trim()).filter(Boolean),
          })),
          variants: values.variants.map((v) => ({
            optionValues: v.optionValues,
            price: v.price.trim(),
            sku: emptyToNull(v.sku),
            stockQty: intOrNull(v.stockQty),
          })),
        }
      : {
          variants: [
            {
              price: values.price.trim(),
              sku: emptyToNull(values.sku),
              stockQty: intOrNull(values.stockQty),
            },
          ],
        }),
  };
}

/** PATCH body — the full v1.3 surface. Variant image rows are derived from each row's imageUrl pick. */
export function buildPatchPayload(
  values: ProductEditorValues,
  opts: PatchBuildOptions,
): UpdateProductInput {
  // Deviation from plan: the shipped images schema is { url, alt?, variantId? } —
  // NO `position` field. Array order conveys position (server rewrites), so the
  // client sends the gallery rows in order and omits `position` entirely.
  const galleryImages = values.images
    .filter((img) => img.variantKey === null)
    .map((img) => ({
      url: img.url,
      alt: emptyToNull(img.alt),
      variantId: null,
    }));
  const variantImages =
    values.productType === "variable"
      ? values.variants
          .filter((v) => v.id && v.imageUrl !== "")
          .map((v) => ({ url: v.imageUrl, alt: null, variantId: v.id! }))
      : [];
  return {
    name: values.name.trim(),
    description: values.description,
    status: values.status,
    brandId: emptyToNull(values.brandId),
    // Plan A canonical §6: categoryIds[] with index 0 = primary (NOT categories:[{id,isPrimary}]).
    categoryIds: ((): string[] => {
      const primary = values.primaryCategoryId || values.categoryIds[0] || "";
      return primary === ""
        ? values.categoryIds
        : [primary, ...values.categoryIds.filter((id) => id !== primary)];
    })(),
    tagIds: values.tagIds,
    images: [...galleryImages, ...variantImages],
    url: emptyToNull(values.url),
    slug: emptyToNull(values.slug),
    metaTitle: emptyToNull(values.metaTitle),
    metaDescription: emptyToNull(values.metaDescription),
    minOrderQty: intOrNull(values.minOrderQty),
    maxOrderQty: intOrNull(values.maxOrderQty),
    qtyStep: intOrNull(values.qtyStep),
    soldIndividually: values.soldIndividually,
    requiresShipping: values.requiresShipping,
    virtual: values.virtual,
    attributes: Object.fromEntries(
      values.attributes.map((row) => [row.key.trim(), row.value.trim()]),
    ),
    ...(values.productType === "variable"
      ? {
          options: values.options.map((o) => ({
            name: o.name.trim(),
            values: o.values.split(",").map((v) => v.trim()).filter(Boolean),
          })),
        }
      : {}),
    variants: buildVariantPayloads(values, opts),
  };
}
