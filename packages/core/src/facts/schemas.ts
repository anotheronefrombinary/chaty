/**
 * @chaty/core/facts — zod value shapes for the `business_facts` table
 * (SPEC §16.1 "the truth boundary"). These are the STRUCTURED facts the agent
 * answers from verbatim (`get_business_facts`) instead of RAG over prose:
 * hours, address, phone, payment methods, delivery zones — plus free-form
 * `custom:*` facts.
 *
 * Every value is validated (and money-normalized) on the WRITE path so that
 * `getBusinessFacts` can return stored values verbatim on the read path. Money
 * (delivery fees) is a numeric(12,2) STRING end-to-end — never a float
 * (CLAUDE.md). `compute_delivery` never does arithmetic on it; it selects one
 * zone and returns that zone's fee unchanged.
 */
import { z } from "zod";

/** The structured, first-class fact keys (SPEC §16.1). `custom:*` is the escape hatch. */
export const KNOWN_FACT_KEYS = [
  "working_hours",
  "address",
  "phone",
  "payment_methods",
  "delivery_zones",
] as const;

export type KnownFactKey = (typeof KNOWN_FACT_KEYS)[number];

/** custom:<slug> — lowercase, url-safe, ≤64 chars. Keeps the key dot/pipe-free. */
export const CUSTOM_FACT_KEY_REGEX = /^custom:[a-z0-9][a-z0-9_-]{0,63}$/;

const KNOWN_KEY_SET = new Set<string>(KNOWN_FACT_KEYS);

export function isKnownFactKey(key: string): key is KnownFactKey {
  return KNOWN_KEY_SET.has(key);
}

export function isCustomFactKey(key: string): boolean {
  return CUSTOM_FACT_KEY_REGEX.test(key);
}

/** A valid fact key is either a known key or a well-formed custom:<slug>. */
export const factKeySchema = z
  .string()
  .trim()
  .refine((k) => isKnownFactKey(k) || isCustomFactKey(k), {
    message: `key must be one of ${KNOWN_FACT_KEYS.join(", ")} or custom:<slug> (lowercase, [a-z0-9_-], ≤64 chars)`,
  });

// ---------------------------------------------------------------------------
// Money (delivery fee) — numeric(12,2) string, never a float.
// ---------------------------------------------------------------------------

/** numeric(12,2): up to 10 integer digits, optional 1–2 decimals. */
const FEE_REGEX = /^\d{1,10}(\.\d{1,2})?$/;

/** Coerce a number|string fee to a canonical money string, or null if invalid. */
function moneyStringFrom(v: number | string): string | null {
  let s: string;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) return null;
    s = String(v);
  } else {
    s = v.trim();
  }
  return FEE_REGEX.test(s) ? s : null;
}

/** Pad a validated money string to exactly 2 decimals — pure string ops, no float math. */
function toTwoDecimals(s: string): string {
  const dot = s.indexOf(".");
  if (dot === -1) return `${s}.00`;
  const frac = s.slice(dot + 1);
  return frac.length === 1 ? `${s}0` : s;
}

/**
 * Delivery fee. Accepts the SPEC's `fee: 5` (number) or a money string; stores
 * the canonical 2-decimal string ("5" → "5.00"). No currency here — the tenant
 * default currency lives in tenant.settings (SPEC §11.2).
 */
export const feeSchema = z
  .union([z.number(), z.string()])
  .refine((v) => moneyStringFrom(v) !== null, {
    message:
      'fee must be a non-negative amount with up to 10 integer digits and ≤2 decimals (e.g. 5 or "4.50")',
  })
  .transform((v) => toTwoDecimals(moneyStringFrom(v as number | string)!));

// ---------------------------------------------------------------------------
// Per-key value schemas.
// ---------------------------------------------------------------------------

/** "09:00" 24-hour time. */
const timeHHmm = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "time must be HH:MM (24-hour)");

/**
 * working_hours — either a free-form line ("Mon–Fri 9:00–18:00") or a
 * structured week with an optional timezone (SPEC §17.4 timezone field).
 */
export const workingHoursSchema = z.union([
  z.string().trim().min(1).max(500),
  z.strictObject({
    timezone: z.string().trim().min(1).max(64).optional(),
    days: z
      .array(
        z.strictObject({
          day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]),
          open: timeHHmm,
          close: timeHHmm,
        }),
      )
      .max(21)
      .optional(),
    note: z.string().trim().max(1000).optional(),
  }),
]);

export const addressSchema = z.string().trim().min(1).max(500);

export const phoneSchema = z
  .string()
  .trim()
  .min(3)
  .max(40)
  .regex(/^[+()\-\s0-9]+$/, "phone may contain digits, spaces, and + - ( )");

export const paymentMethodsSchema = z
  .array(z.string().trim().min(1).max(60))
  .min(1)
  .max(30);

/**
 * delivery_zones — [{ zone, fee, days, aliases? }] (SPEC §16.1). `aliases`
 * gives compute_delivery extra names to match a destination against (e.g. a
 * transliteration or neighborhood). Empty array is allowed (= "not configured
 * yet"). The array itself is the source of truth for compute_delivery.
 */
export const deliveryZoneSchema = z.strictObject({
  zone: z.string().trim().min(1).max(120),
  fee: feeSchema,
  days: z.string().trim().min(1).max(60),
  aliases: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
});

export type DeliveryZone = z.infer<typeof deliveryZoneSchema>;

export const deliveryZonesSchema = z.array(deliveryZoneSchema).max(200);

/** custom:* — a free-form answer string (an owner-authored fact). */
export const customFactValueSchema = z.string().trim().min(1).max(4000);

/** Map of known key → its value schema. */
export const factValueSchemas = {
  working_hours: workingHoursSchema,
  address: addressSchema,
  phone: phoneSchema,
  payment_methods: paymentMethodsSchema,
  delivery_zones: deliveryZonesSchema,
} as const;

/** The value schema for a (already-validated) fact key. */
export function factValueSchemaFor(key: string): z.ZodType {
  if (isKnownFactKey(key)) return factValueSchemas[key];
  // key was validated by factKeySchema, so anything else is custom:*
  return customFactValueSchema;
}

/**
 * Validate a (key, value) pair: the key must be known or custom:*, and the
 * value must satisfy that key's shape. Returns the normalized pair (fees
 * padded to 2 decimals, strings trimmed). Throws a ZodError on any violation —
 * admin routes map that to 400.
 */
export function parseBusinessFact(
  key: string,
  value: unknown,
): { key: string; value: unknown } {
  const parsedKey = factKeySchema.parse(key);
  const parsedValue = factValueSchemaFor(parsedKey).parse(value);
  return { key: parsedKey, value: parsedValue };
}
