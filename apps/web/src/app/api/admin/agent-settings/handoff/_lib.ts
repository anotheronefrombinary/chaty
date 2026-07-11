/**
 * Handoff-rules config: the tenant's free-text "when to hand off to a human"
 * guidance (SPEC §15.2 Agent settings — "handoff rules and contact targets").
 * The contact TARGETS (email/telegram alert destinations) are the existing
 * notification_routes surface (event='handoff'), managed by
 * /api/admin/integrations/routes; this module owns only the guidance string,
 * persisted at tenants.settings.handoff_guidance.
 *
 * Not a route file: schema + write live here so they are unit-testable without
 * the `@/lib/guard` alias. `z.strictObject` is the §5.4 mass-assignment guard —
 * no other settings key is reachable through this path. The write is one
 * withTenant transaction with a PK-targeted `settings` merge, so every unrelated
 * settings key (tone, about, brand_color, allowed_domains …) survives.
 */
import { tenants, withTenant } from "@chaty/db";
import { z } from "zod";

type TenantRow = typeof tenants.$inferSelect;

/** The settings key the guidance is stored under. */
export const HANDOFF_GUIDANCE_KEY = "handoff_guidance";

/**
 * Strict body. An empty string is allowed and CLEARS the guidance (stores "");
 * the route treats that as a valid save, not an empty patch.
 */
export const handoffPatchSchema = z.strictObject({
  guidance: z.string().trim().max(2000),
});

export type HandoffPatch = z.infer<typeof handoffPatchSchema>;

/** Read the stored guidance for the tenant (or "" when unset). */
export function readHandoffGuidance(
  settings: Record<string, unknown> | null | undefined,
): string {
  const raw = settings?.[HANDOFF_GUIDANCE_KEY];
  return typeof raw === "string" ? raw : "";
}

/**
 * Merge settings.handoff_guidance into the tenant row and return it. Same
 * PK-targeted upsert shape as writeWidgetSettings / updateTenantProfile.
 */
export async function writeHandoffGuidance(
  tenantId: string,
  guidance: string,
): Promise<TenantRow> {
  const updated = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tenantId),
    });
    if (!current) return null;
    const merged = {
      ...((current.settings ?? {}) as Record<string, unknown>),
      [HANDOFF_GUIDANCE_KEY]: guidance,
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
  if (!updated) throw new Error(`writeHandoffGuidance: tenant ${tenantId} not found`);
  return updated;
}
