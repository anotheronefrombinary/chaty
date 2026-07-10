/**
 * Widget-appearance admin write path (SPEC §5.4 mass-assignment guard, §14.1,
 * §15.2 "widget appearance").
 *
 * STRICT field whitelist: `z.strictObject` rejects any key not listed here, so a
 * probe carrying credit_balance / litellm_key / public_key / model / agent_paused
 * fails loudly (400) instead of being silently stripped — privileged fields are
 * unreachable from this route by construction. Body keys are snake_case to match
 * the storage keys and the sibling /api/admin/agent-settings surface.
 *
 * The write merges the whitelisted keys into tenants.settings inside one
 * withTenant transaction, preserving unrelated keys (tone, about, currency,
 * business facts, …) — a PK-targeted upsert identical to updateTenantProfile /
 * writeAgentSettings.
 */
import { tenants, withTenant } from "@chaty/db";
import { z } from "zod";
import {
  HEX_COLOR_RE,
  MAX_SUGGESTED_QUESTION_LEN,
  MAX_SUGGESTED_QUESTIONS,
  WIDGET_SETTINGS_KEYS,
} from "./config";

type TenantRow = typeof tenants.$inferSelect;

/** #rgb / #rrggbb, normalized to lowercase. */
const hexColorSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HEX_COLOR_RE, "brand_color must be a hex color like #4f46e5 or #fff");

/** A host-like token: shop.example.com, *.example.com, localhost:3000. Mirrors agent-settings. */
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9.:*-]+$/, "Use a domain like shop.example.com");

/**
 * The whitelist. Every field optional; the route rejects an all-empty body.
 * strictObject => unknown keys 400 (the §5.4 guard).
 */
export const widgetSettingsSchema = z.strictObject({
  brand_color: hexColorSchema.optional(),
  welcome_message: z.string().trim().max(1000).optional(),
  suggested_questions: z
    .array(z.string().trim().min(1).max(MAX_SUGGESTED_QUESTION_LEN))
    .max(MAX_SUGGESTED_QUESTIONS)
    .optional(),
  ai_disclosure: z.boolean().optional(),
  disclosure_text: z.string().trim().max(200).optional(),
  launcher_position: z.enum(["bottom-right", "bottom-left"]).optional(),
  allowed_domains: z.array(domainSchema).max(20).optional(),
});

export type WidgetSettingsPatch = z.infer<typeof widgetSettingsSchema>;

/** Map a validated body to the settings keys to merge (only provided fields). */
export function buildSettingsPatch(body: WidgetSettingsPatch): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (body.brand_color !== undefined) patch[WIDGET_SETTINGS_KEYS.brandColor] = body.brand_color;
  if (body.welcome_message !== undefined)
    patch[WIDGET_SETTINGS_KEYS.welcomeMessage] = body.welcome_message;
  if (body.suggested_questions !== undefined)
    patch[WIDGET_SETTINGS_KEYS.suggestedQuestions] = body.suggested_questions;
  if (body.ai_disclosure !== undefined)
    patch[WIDGET_SETTINGS_KEYS.aiDisclosure] = body.ai_disclosure;
  if (body.disclosure_text !== undefined)
    patch[WIDGET_SETTINGS_KEYS.disclosureText] = body.disclosure_text;
  if (body.launcher_position !== undefined)
    patch[WIDGET_SETTINGS_KEYS.launcherPosition] = body.launcher_position;
  if (body.allowed_domains !== undefined)
    patch[WIDGET_SETTINGS_KEYS.allowedDomains] = body.allowed_domains;
  return patch;
}

/**
 * Merge `patch` into tenant.settings inside one withTenant tx and return the
 * updated row. PK-targeted upsert: the INSERT arm never runs (the id conflict
 * always fires); ON CONFLICT (id) DO UPDATE touches only `settings`.
 */
export async function writeWidgetSettings(
  tenantId: string,
  patch: Record<string, unknown>,
): Promise<TenantRow> {
  const updated = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tenantId),
    });
    if (!current) return null;

    const merged = {
      ...((current.settings ?? {}) as Record<string, unknown>),
      ...patch,
    };
    const [row] = await tx
      .insert(tenants)
      .values({
        id: current.id,
        name: current.name,
        slug: current.slug,
        publicKey: current.publicKey,
        settings: current.settings,
      })
      .onConflictDoUpdate({ target: tenants.id, set: { settings: merged } })
      .returning();
    return row ?? null;
  });
  if (!updated) throw new Error(`writeWidgetSettings: tenant ${tenantId} not found`);
  return updated;
}
