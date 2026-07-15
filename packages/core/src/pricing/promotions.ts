/**
 * v1.3 §1/§2 promotions — zod configs (discriminated per `type` column) + CRUD.
 * PROMO CURRENCY RULE: every config carrying a monetary field carries a
 * REQUIRED uppercase ISO-4217 `currency` — amount_off, cart_amount, and
 * cart_percent WHEN min_subtotal is set. percent_off, bare cart_percent, bxgy
 * (percent-based) and free_shipping are currency-agnostic. Percent values are
 * stored with ≤2dp (basis-point safe). Codes are UPPERCASED on write; unique
 * (tenant_id, code) via the partial index; manual promos are the only v1.3
 * source (sync does not write promotions).
 */
import { promotions, withTenant, type TenantTx } from "@chaty/db";
import { z } from "zod";
import { CoreError, translateDbError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { moneySchema } from "../products/schemas";
import { enqueueTranslateBestEffort } from "../translations";

const currencyCode = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);
/** ≤2dp percent in (0, 100] — basis-point exact. */
const percent2dp = z.number().gt(0).max(100).multipleOf(0.01);

export const appliesToSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("all") }),
  z.strictObject({ scope: z.literal("products"), ids: z.array(z.uuid()).min(1).max(500) }),
  z.strictObject({ scope: z.literal("categories"), ids: z.array(z.uuid()).min(1).max(500) }),
  z.strictObject({ scope: z.literal("brands"), ids: z.array(z.uuid()).min(1).max(500) }),
]);
export type AppliesTo = z.output<typeof appliesToSchema>;

export const percentOffConfigSchema = z.strictObject({ percent: percent2dp });
export const amountOffConfigSchema = z.strictObject({
  amount: moneySchema,
  currency: currencyCode,
});
export const bxgyConfigSchema = z.strictObject({
  buyQty: z.number().int().min(1).max(100),
  buyScope: appliesToSchema,
  getQty: z.number().int().min(1).max(100),
  getScope: appliesToSchema,
  /** 1-100; 100 = free */
  getPercent: percent2dp,
});
export const cartPercentConfigSchema = z
  .strictObject({
    percent: percent2dp,
    minSubtotal: moneySchema.optional(),
    currency: currencyCode.optional(),
  })
  .superRefine((c, ctx) => {
    if (c.minSubtotal !== undefined && c.currency === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["currency"],
        message: "currency is REQUIRED when min_subtotal is set (§2 promo currency rule)",
        input: c,
      });
    }
  });
export const cartAmountConfigSchema = z.strictObject({
  amount: moneySchema,
  currency: currencyCode,
  minSubtotal: moneySchema.optional(),
});
export const freeShippingConfigSchema = z.strictObject({});

export const PROMOTION_TYPES = [
  "percent_off", "amount_off", "bxgy", "cart_percent", "cart_amount", "free_shipping",
] as const;
export type PromotionType = (typeof PROMOTION_TYPES)[number];

export const CONFIG_SCHEMAS: Record<PromotionType, z.ZodType> = {
  percent_off: percentOffConfigSchema,
  amount_off: amountOffConfigSchema,
  bxgy: bxgyConfigSchema,
  cart_percent: cartPercentConfigSchema,
  cart_amount: cartAmountConfigSchema,
  free_shipping: freeShippingConfigSchema,
};

export type PercentOffConfig = z.output<typeof percentOffConfigSchema>;
export type AmountOffConfig = z.output<typeof amountOffConfigSchema>;
export type BxgyConfig = z.output<typeof bxgyConfigSchema>;
export type CartPercentConfig = z.output<typeof cartPercentConfigSchema>;
export type CartAmountConfig = z.output<typeof cartAmountConfigSchema>;
export type FreeShippingConfig = z.output<typeof freeShippingConfigSchema>;
/** Per-type config outputs unioned — `apply.ts` narrows via `promo.type`. */
export type PromotionConfig =
  | PercentOffConfig
  | AmountOffConfig
  | BxgyConfig
  | CartPercentConfig
  | CartAmountConfig
  | FreeShippingConfig;

export const promotionCreateSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(255),
    code: z.string().trim().min(1).max(64).toUpperCase().nullable().optional(),
    type: z.enum(PROMOTION_TYPES),
    config: z.record(z.string(), z.unknown()).default({}),
    appliesTo: appliesToSchema.default({ scope: "all" }),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    active: z.boolean().default(true),
  })
  .superRefine((input, ctx) => {
    const parsed = CONFIG_SCHEMAS[input.type].safeParse(input.config);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ ...issue, path: ["config", ...issue.path] });
      }
    }
  });

/** Patch schema — every field optional; config re-validated against the effective type in the service. */
export const promotionPatchSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(255).optional(),
    code: z.string().trim().min(1).max(64).toUpperCase().nullable().optional(),
    type: z.enum(PROMOTION_TYPES).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    appliesTo: appliesToSchema.optional(),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    active: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { error: "empty patch" });

export type PromotionRecord = typeof promotions.$inferSelect;
export type PromotionCreateInput = z.input<typeof promotionCreateSchema>;
export type PromotionPatchInput = z.input<typeof promotionPatchSchema>;

const hasKey = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

async function loadPromotionTx(
  tx: TenantTx,
  tenantId: string,
  id: string,
): Promise<PromotionRecord | null> {
  const { and, eq } = drizzleOperators(tx);
  const rows = await tx
    .select()
    .from(promotions)
    .where(and(eq(promotions.id, id), eq(promotions.tenantId, tenantId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function createPromotion(tenantId: string, raw: unknown): Promise<PromotionRecord> {
  const input = promotionCreateSchema.parse(raw);
  // Store the CANONICAL config (currency uppercased, money trimmed) — the
  // create schema only validated it; re-parse through the per-type schema to
  // persist the transformed value. Never throws here (superRefine passed).
  const config = CONFIG_SCHEMAS[input.type].parse(input.config);
  const created = await withTenant(tenantId, async (tx) => {
    try {
      const rows = await tx
        .insert(promotions)
        .values({
          tenantId,
          name: input.name,
          code: input.code ?? null,
          type: input.type,
          config,
          appliesTo: input.appliesTo,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          active: input.active,
          source: "manual",
        })
        .returning();
      return rows[0]!;
    } catch (error) {
      translateDbError(error, "promotion");
    }
  });
  // §5: refresh machine translations for the new promotion (best-effort, no-op when off).
  await enqueueTranslateBestEffort(tenantId, "promotion", created.id);
  return created;
}

export async function updatePromotion(
  tenantId: string,
  id: string,
  raw: unknown,
): Promise<PromotionRecord | null> {
  const patch = promotionPatchSchema.parse(raw);
  const result = await withTenant(tenantId, async (tx) => {
    const existing = await loadPromotionTx(tx, tenantId, id);
    if (!existing) return null;

    // Re-validate config against the (possibly patched) type — a type change
    // must not leave a config the new type would reject.
    const newType = (patch.type ?? existing.type) as PromotionType;
    const configSchema = CONFIG_SCHEMAS[newType];
    if (!configSchema) {
      throw new CoreError("validation", `promotion: unsupported type "${newType}"`);
    }
    const rawConfig = hasKey(patch, "config") ? patch.config : existing.config;
    const config = configSchema.parse(rawConfig);

    const { and, eq } = drizzleOperators(tx);
    const setValues: Partial<typeof promotions.$inferInsert> = { updatedAt: new Date(), config };
    if (patch.name !== undefined) setValues.name = patch.name;
    if (hasKey(patch, "code")) setValues.code = patch.code ?? null;
    if (patch.type !== undefined) setValues.type = patch.type;
    if (patch.appliesTo !== undefined) setValues.appliesTo = patch.appliesTo;
    if (hasKey(patch, "startsAt")) setValues.startsAt = patch.startsAt ?? null;
    if (hasKey(patch, "endsAt")) setValues.endsAt = patch.endsAt ?? null;
    if (patch.active !== undefined) setValues.active = patch.active;

    let rows: PromotionRecord[];
    try {
      rows = await tx
        .update(promotions)
        .set(setValues)
        .where(and(eq(promotions.id, id), eq(promotions.tenantId, tenantId)))
        .returning();
    } catch (error) {
      translateDbError(error, "promotion");
    }
    return rows[0]!;
  });
  // §5: name may have changed — refresh machine translations.
  if (result !== null) await enqueueTranslateBestEffort(tenantId, "promotion", result.id);
  return result;
}

export async function deletePromotion(tenantId: string, id: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    const rows = await tx
      .delete(promotions)
      .where(and(eq(promotions.id, id), eq(promotions.tenantId, tenantId)))
      .returning({ id: promotions.id });
    return rows.length > 0;
  });
}

export async function listPromotions(tenantId: string): Promise<PromotionRecord[]> {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators(tx);
    return tx
      .select()
      .from(promotions)
      .where(eq(promotions.tenantId, tenantId))
      .orderBy(promotions.id);
  });
}
