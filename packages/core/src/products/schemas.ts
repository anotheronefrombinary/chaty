/**
 * Zod v4 input schemas for the product services — exported for reuse by the
 * admin UI (react-hook-form resolvers) and the API routes. The services parse
 * these themselves, so EVERY write path (routes, CSV import, future catalog
 * sync) enforces the same contract.
 *
 * Money is numeric(12,2) strings end-to-end — never floats (CLAUDE.md).
 * Currency is deliberately absent from all inputs: the service stamps it from
 * tenant settings.currency (SPEC §11.2 — nothing silently becomes USD).
 */
import { z } from "zod";

/** numeric(12,2): up to 10 integer digits, optional 1–2 decimals. */
export const MONEY_REGEX = /^\d{1,10}(\.\d{1,2})?$/;

export const moneySchema = z
  .string()
  .trim()
  .regex(
    MONEY_REGEX,
    'must be a plain money string like "49.90" (max 10 integer digits, up to 2 decimals, no currency symbol)',
  );

export const productTypeSchema = z.enum(["simple", "variable"]);
export const productSourceSchema = z.enum([
  "manual",
  "csv",
  "woocommerce",
  "shopify",
  "cscart",
]);
export const stockStatusSchema = z.enum([
  "in_stock",
  "out_of_stock",
  "unknown",
]);

const nonEmptyTrimmed = (max: number) => z.string().trim().min(1).max(max);
/** Trimmed text where "" is treated as null (clears the field). */
const emptyableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v));

export const attributesInputSchema = z.record(
  z.string().min(1).max(100),
  z.string().max(500),
);

export const optionsInputSchema = z
  .array(
    z.strictObject({
      name: nonEmptyTrimmed(80),
      values: z.array(nonEmptyTrimmed(120)).min(1).max(100),
    }),
  )
  .max(10);

export const variantInputSchema = z.strictObject({
  /** Update path only: pin the input to an existing variant row. */
  id: z.uuid().optional(),
  sku: z.string().trim().max(120).optional().nullable(),
  /** {"Size":"M"} — normalized (lowercased/trimmed keys AND values) on write. */
  optionValues: z
    .record(z.string().min(1).max(80), z.string().min(1).max(120))
    .optional(),
  price: moneySchema,
  compareAtPrice: moneySchema.optional().nullable(),
  /** Omitted → derived from stockQty (>0 in_stock, 0 out_of_stock, null unknown). */
  stockStatus: stockStatusSchema.optional(),
  stockQty: z.number().int().min(0).max(1_000_000_000).optional().nullable(),
  imageUrl: z.url().max(2000).optional().nullable(),
  externalId: z.string().trim().min(1).max(255).optional().nullable(),
  active: z.boolean().optional(),
});

const productCoreFields = {
  name: nonEmptyTrimmed(500),
  description: emptyableText(10_000).optional().nullable(),
  brand: emptyableText(255).optional().nullable(),
  category: emptyableText(255).optional().nullable(),
  options: optionsInputSchema.optional(),
  attributes: attributesInputSchema.optional(),
  imageUrl: z.url().max(2000).optional().nullable(),
  url: z.url().max(2000).optional().nullable(),
  externalId: z.string().trim().min(1).max(255).optional().nullable(),
};

interface IssueSink {
  addIssue: (issue: {
    code: "custom";
    path: (string | number)[];
    message: string;
    input: unknown;
  }) => void;
}

function checkVariantShape(
  productType: "simple" | "variable",
  variants: readonly z.infer<typeof variantInputSchema>[],
  ctx: IssueSink,
): void {
  if (productType === "simple") {
    if (variants.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["variants"],
        message:
          "a simple product has exactly one default variant (its price/stock carrier)",
        input: variants,
      });
    }
    const optionValues = variants[0]?.optionValues;
    if (optionValues && Object.keys(optionValues).length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["variants", 0, "optionValues"],
        message:
          "a simple product's default variant cannot carry option values — use productType 'variable'",
        input: optionValues,
      });
    }
    return;
  }
  for (const [index, variant] of variants.entries()) {
    if (
      !variant.optionValues ||
      Object.keys(variant.optionValues).length === 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["variants", index, "optionValues"],
        message:
          "every variant of a variable product needs at least one option value",
        input: variant.optionValues,
      });
    }
  }
}

export const createProductInputSchema = z
  .strictObject({
    ...productCoreFields,
    productType: productTypeSchema.default("simple"),
    active: z.boolean().default(true),
    source: productSourceSchema.default("manual"),
    /**
     * ≥1 always — the SPEC §3 invariant is structural: a simple product's
     * single entry IS the default '{}' variant, inserted in the same
     * transaction as the parent.
     */
    variants: z.array(variantInputSchema).min(1).max(200),
  })
  .superRefine((input, ctx) => {
    checkVariantShape(input.productType, input.variants, ctx);
  });

export type CreateProductInput = z.input<typeof createProductInputSchema>;
export type ParsedCreateProductInput = z.output<
  typeof createProductInputSchema
>;
export type VariantInput = z.output<typeof variantInputSchema>;

/**
 * PATCH semantics: absent field → unchanged; null → cleared.
 * `variants`, when present, is the authoritative full replacement set
 * (matched to existing rows by id, then external_id, then option signature;
 * unmatched existing rows are deleted — the set can never become empty).
 * productType and source are identity and not patchable in v1.
 */
export const updateProductInputSchema = z
  .strictObject({
    name: nonEmptyTrimmed(500).optional(),
    description: productCoreFields.description,
    brand: productCoreFields.brand,
    category: productCoreFields.category,
    options: optionsInputSchema.optional(),
    attributes: attributesInputSchema.optional(),
    imageUrl: z.url().max(2000).optional().nullable(),
    url: z.url().max(2000).optional().nullable(),
    externalId: z.string().trim().min(1).max(255).optional().nullable(),
    active: z.boolean().optional(),
    variants: z.array(variantInputSchema).min(1).max(200).optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "empty patch — provide at least one field to update",
  });

export type UpdateProductInput = z.input<typeof updateProductInputSchema>;
export type ParsedUpdateProductInput = z.output<
  typeof updateProductInputSchema
>;

/**
 * List parameters — accepts native types (service callers) AND query-string
 * values (routes): active/inStockOnly "true"/"false", page/pageSize numeric
 * strings. `search` is the SPEC §4 recall-first hybrid (OR+prefix tsquery OR
 * word_similarity > 0.3, blended rank — landed week 2, replacing the week-1
 * ILIKE). `inStockOnly=true` mirrors §4's EXISTS variant guard with the
 * stock filter applied.
 */
export const listProductsQuerySchema = z.object({
  search: z.string().trim().min(1).max(200).optional(),
  /** category match (case-insensitive ilike) — pushed into SQL, not JS-filtered */
  category: z.string().trim().min(1).max(120).optional(),
  /** attribute containment; keys+values must be pre-normalized (lowercased) by the caller */
  filters: z.record(z.string(), z.string()).optional(),
  /** parent price_min <= maxPrice (denormalized from active variants) */
  maxPrice: z.coerce.number().nonnegative().optional(),
  active: z
    .union([
      z.boolean(),
      z.enum(["true", "false"]).transform((v) => v === "true"),
    ])
    .optional(),
  inStockOnly: z
    .union([
      z.boolean(),
      z.enum(["true", "false"]).transform((v) => v === "true"),
    ])
    .optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export type ListProductsQuery = z.input<typeof listProductsQuerySchema>;
export type ParsedListProductsQuery = z.output<typeof listProductsQuerySchema>;
