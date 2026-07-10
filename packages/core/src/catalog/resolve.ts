/**
 * Catalog connection resolution (§11.2 / §14.6). Unlike the channel webhook,
 * catalog sync ALWAYS knows its tenant (the pg-boss job payload carries
 * { tenantId, connectionId }), so this reads inside withTenant(tenantId) — no
 * cross-tenant role. Credentials are decrypted here; an undecryptable/plaintext
 * credential returns null (a clear failed-connection, never a crash).
 */
import { catalogConnections, withTenant } from "@chaty/db";
import { decryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { catalogPlatformSchema, type CatalogConnection } from "./types";

function decryptCreds(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * The catalog connection with DECRYPTED credentials, in the tenant's RLS
 * context. Returns null when absent for this tenant, when the platform text is
 * unrecognized, or when the credential can't be decrypted.
 */
export async function resolveCatalogConnection(
  tenantId: string,
  connectionId: string,
): Promise<CatalogConnection | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        id: catalogConnections.id,
        tenantId: catalogConnections.tenantId,
        platform: catalogConnections.platform,
        currency: catalogConnections.currency,
        status: catalogConnections.status,
        credentials: catalogConnections.credentials,
      })
      .from(catalogConnections)
      .where(and(eq(catalogConnections.id, connectionId), eq(catalogConnections.tenantId, tenantId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const platform = catalogPlatformSchema.safeParse(row.platform);
    if (!platform.success) return null;
    const credentials = decryptCreds(row.credentials);
    if (credentials === null) return null;
    return {
      id: row.id,
      tenantId: row.tenantId,
      platform: platform.data,
      currency: row.currency,
      status: row.status,
      credentials,
    };
  });
}
