/**
 * Per-tenant agent pause toggle (SPEC §15.2 Settings danger zone; enforced in
 * lib/chat/handler.ts — a paused tenant's agent returns the offline state and
 * spends no credits). Distinct from the §17.3 platform-wide kill switch
 * (platform_flags.platform_paused), which halts EVERY tenant at once.
 *
 * Not a route file: the write lives here so it is unit-testable without the
 * `@/lib/guard` alias. `agent_paused` is a PRIVILEGED column (it is intentionally
 * NOT in the tenant/agent-settings PATCH whitelists — the §5.4 guard), so this
 * dedicated, owner-gated, single-purpose write is the sanctioned path, exactly
 * like the platform kill-switch route is for the global flag.
 */
import { tenants, withTenant } from "@chaty/db";

type TenantRow = typeof tenants.$inferSelect;

/**
 * Set tenants.agent_paused. One withTenant transaction; PK-targeted upsert whose
 * DO UPDATE touches only agent_paused (same shape as updateTenantProfile).
 */
export async function setAgentPaused(
  tenantId: string,
  paused: boolean,
): Promise<TenantRow> {
  const updated = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tenantId),
    });
    if (!current) return null;
    const [row] = await tx
      .insert(tenants)
      .values({
        id: current.id,
        name: current.name,
        slug: current.slug,
        publicKey: current.publicKey,
        settings: current.settings,
      })
      .onConflictDoUpdate({ target: tenants.id, set: { agentPaused: paused } })
      .returning();
    return row ?? null;
  });
  if (!updated) throw new Error(`setAgentPaused: tenant ${tenantId} not found`);
  return updated;
}
