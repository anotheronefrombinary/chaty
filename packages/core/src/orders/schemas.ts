/**
 * Zod boundary schemas for the orders module (SPEC §3 iron rule 5). Every
 * external input — the model's tool args, an admin status change — is validated
 * here before any DB work. The model NEVER supplies a variant_id or a price:
 * the tool contract is {productId, selectedOptions, qty} + contact only.
 */
import { z } from "zod";

/** One requested line. Note the absence of any price/variant field on purpose. */
export const orderItemInputSchema = z.object({
  productId: z.string().min(1).max(64),
  /** e.g. {"Size":"M","Color":"Red"} — matched case-insensitively like §11.2 attributes. */
  selectedOptions: z.record(z.string(), z.string()).optional(),
  qty: z.number().int().min(1).max(999),
});
export type OrderItemInput = z.infer<typeof orderItemInputSchema>;

/** Optional trimmed free-text (all optional keys). Empty strings are dropped downstream. */
const contactField = z.string().trim().max(500).optional();

/** Customer/shipping details collected in conversation (all optional, all PII — §14.6). */
export const orderContactSchema = z.object({
  name: contactField,
  phone: contactField,
  email: contactField,
  address: contactField,
  comment: contactField,
});
export type OrderContact = z.infer<typeof orderContactSchema>;

/** Drop empty/whitespace-only contact fields to a clean sparse object. */
export function cleanContact(raw: OrderContact | undefined): OrderContact {
  const out: OrderContact = {};
  if (!raw) return out;
  for (const key of ["name", "phone", "email", "address", "comment"] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.trim() !== "") out[key] = value.trim();
  }
  return out;
}

export const previewOrderInputSchema = z.object({
  items: z.array(orderItemInputSchema).min(1).max(50),
  contact: orderContactSchema.optional(),
  /** §2 coupon: matched case-insensitively against code-bearing promotions. */
  couponCode: z.string().trim().min(1).max(64).optional(),
});
export type PreviewOrderInput = z.infer<typeof previewOrderInputSchema>;

/** Order lifecycle (SPEC §11.3 orders.status enum). */
export const ORDER_STATUSES = [
  "new",
  "confirmed",
  "shipped",
  "completed",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const orderStatusSchema = z.enum(ORDER_STATUSES);

/** Order provenance (SPEC §11.3 orders.source enum). */
export const ORDER_SOURCES = [
  "agent",
  "manual",
  "woocommerce",
  "shopify",
  "cscart",
] as const;
export type OrderSource = (typeof ORDER_SOURCES)[number];
