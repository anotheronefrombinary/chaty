/**
 * Channel connection resolution (§11.1 / §14.6).
 *
 * The inbound webhook is UNAUTHENTICATED and only knows the connection id from
 * its URL, so it resolves the owning tenant with ONE cross-tenant read on the
 * BYPASSRLS dispatcher role (dangerouslyCrossTenantDb — the same pattern the
 * §11.3 Telegram platform webhook uses). It then decrypts the credentials and
 * hands the dispatcher a (tenant, connection) pair; every durable write the
 * dispatcher makes runs inside withTenant(tenant.id) so RLS applies.
 *
 * A missing row, a wrong platform, a disabled connection, or an
 * undecryptable/plaintext credential is returned as a typed { ok:false } — a
 * clear no-op / failed-connection, NEVER a crash (channel-gated like OpenAI).
 */
import { channelConnections, dangerouslyCrossTenantDb, tenants, withTenant } from "@chaty/db";
import { decryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { channelPlatformSchema, type ChannelConnection, type ChannelPlatform, type ChannelTenant } from "./types";

export type ChannelResolution =
  | { ok: true; tenant: ChannelTenant; connection: ChannelConnection }
  | { ok: false; reason: "not_found" | "platform_mismatch" | "disabled" | "invalid_credentials" };

function toSettings(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Decrypt the stored ciphertext credentials into an object, or null on any failure. */
function decryptCreds(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null; // plaintext object / null / never-encrypted
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? obj : null;
  } catch {
    return null; // wrong key / tampered / malformed → invalid credential
  }
}

/**
 * Resolve a channel connection by id for a webhook delivery. Cross-tenant read
 * (dispatcher role) → decrypt → typed result. `expectedPlatform` (from the
 * webhook URL path) is verified defensively so a connection id can't be replayed
 * against the wrong platform route.
 */
export async function resolveChannelConnection(
  connectionId: string,
  expectedPlatform?: ChannelPlatform,
): Promise<ChannelResolution> {
  const { eq } = drizzleOperators();
  const rows = await dangerouslyCrossTenantDb()
    .select({
      id: channelConnections.id,
      tenantId: channelConnections.tenantId,
      platform: channelConnections.platform,
      externalRef: channelConnections.externalRef,
      status: channelConnections.status,
      credentials: channelConnections.credentials,
    })
    .from(channelConnections)
    .where(eq(channelConnections.id, connectionId))
    .limit(1);
  const row = rows[0];
  if (!row) return { ok: false, reason: "not_found" };

  const platformParsed = channelPlatformSchema.safeParse(row.platform);
  if (!platformParsed.success) return { ok: false, reason: "platform_mismatch" };
  const platform = platformParsed.data;
  if (expectedPlatform !== undefined && platform !== expectedPlatform) {
    return { ok: false, reason: "platform_mismatch" };
  }
  if (row.status !== "active") return { ok: false, reason: "disabled" };

  const credentials = decryptCreds(row.credentials);
  if (credentials === null) return { ok: false, reason: "invalid_credentials" };

  // The tenant row (root table, no RLS) — read on the same dispatcher handle.
  const tenantRows = await dangerouslyCrossTenantDb()
    .select({
      id: tenants.id,
      name: tenants.name,
      agentPaused: tenants.agentPaused,
      litellmKey: tenants.litellmKey,
      settings: tenants.settings,
    })
    .from(tenants)
    .where(eq(tenants.id, row.tenantId))
    .limit(1);
  const tenantRow = tenantRows[0];
  if (!tenantRow) return { ok: false, reason: "not_found" };

  return {
    ok: true,
    tenant: {
      id: tenantRow.id,
      name: tenantRow.name,
      agentPaused: tenantRow.agentPaused,
      litellmKey: tenantRow.litellmKey,
      settings: toSettings(tenantRow.settings),
    },
    connection: {
      id: row.id,
      tenantId: row.tenantId,
      platform,
      externalRef: row.externalRef,
      status: row.status,
      credentials,
    },
  };
}

/**
 * Tenant-scoped read (admin panel / non-webhook paths): the connection with
 * DECRYPTED credentials, inside the caller's own RLS context. Returns null when
 * absent for this tenant or when the credential can't be decrypted.
 */
export async function getChannelConnection(
  tenantId: string,
  connectionId: string,
): Promise<ChannelConnection | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        id: channelConnections.id,
        tenantId: channelConnections.tenantId,
        platform: channelConnections.platform,
        externalRef: channelConnections.externalRef,
        status: channelConnections.status,
        credentials: channelConnections.credentials,
      })
      .from(channelConnections)
      .where(and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const platformParsed = channelPlatformSchema.safeParse(row.platform);
    if (!platformParsed.success) return null;
    const credentials = decryptCreds(row.credentials);
    if (credentials === null) return null;
    return {
      id: row.id,
      tenantId: row.tenantId,
      platform: platformParsed.data,
      externalRef: row.externalRef,
      status: row.status,
      credentials,
    };
  });
}
