/**
 * Resolve a tenant by its widget public_key (SPEC §4, §6).
 *
 * This is inherently PRE-tenant: the widget presents pk_live_… before any GUC
 * exists, exactly like the auth path resolves a session before a tenant. So it
 * reads `tenants` (the tenant ROOT — no tenant_id, no RLS policy) directly on the
 * RLS-bound app pool. No withTenant, no BYPASSRLS. Only the non-secret fields the
 * chat/handoff handlers need are surfaced — litellm_key stays server-side and is
 * handed straight to the model layer, never returned to a caller.
 */
import { getAppDb, tenants } from "@chaty/db";
import { z } from "zod";

/** pk_live_… / pk_test_… — bound the shape before hitting the index. */
const publicKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^pk_[A-Za-z0-9_]+$/);

export interface PublicTenant {
  id: string;
  name: string;
  publicKey: string;
  litellmKey: string | null;
  creditBalance: number;
  agentPaused: boolean;
  settings: Record<string, unknown>;
}

function toPublicTenant(row: typeof tenants.$inferSelect): PublicTenant {
  return {
    id: row.id,
    name: row.name,
    publicKey: row.publicKey,
    litellmKey: row.litellmKey,
    creditBalance: row.creditBalance,
    agentPaused: row.agentPaused,
    settings: (row.settings ?? {}) as Record<string, unknown>,
  };
}

/** The tenant behind this public_key, or null if the key is malformed/unknown. */
export async function getTenantByPublicKey(publicKey: unknown): Promise<PublicTenant | null> {
  const parsed = publicKeySchema.safeParse(publicKey);
  if (!parsed.success) return null;
  const row = await getAppDb().query.tenants.findFirst({
    where: (t, { eq }) => eq(t.publicKey, parsed.data),
  });
  return row ? toPublicTenant(row) : null;
}
