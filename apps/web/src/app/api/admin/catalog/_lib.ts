/**
 * Server-side service for the admin catalog connections (SPEC §11.2 / §14.6 /
 * §15.2 "Integrations → product catalog"). Not a route file — holds the
 * tenant-scoped logic the thin route handlers ride over, and is the unit under
 * test in catalog.test.ts (so it must NOT import the `@/lib/guard` path alias).
 *
 * What it owns:
 *   - Connect WooCommerce (store URL + consumer key/secret), Shopify (shop +
 *     admin token), CS-Cart (store URL + admin email + API key). Credentials are
 *     stored ENCRYPTED (§14.6). ONE store per platform per tenant (the §11.2
 *     audit constraint, enforced by the unique index) — a reconnect updates the
 *     single row in place rather than colliding.
 *   - "Sync now": enqueue a `sync` job ({ tenantId, connectionId, platform,
 *     trigger:'manual' }) — the worker runs the mark-and-sweep syncCatalog
 *     through the SAME createProduct/updateProduct service as every other write.
 *   - Per-connection status surfaced from the row: status (active | failed |
 *     disabled), last_sync_at, and the store currency the last sync stamped.
 *     A `failed` status raises the §11.2 failed-sync banner.
 *
 * §14.6 SECURITY: credentials are ENCRYPTED at rest with the AES-256-GCM helper
 * (encryptCredential) — the DB never sees plaintext and this module never logs
 * it. The list view NEVER returns a decrypted secret: it decrypts server-side
 * only to derive a MASKED hint (the public store URL / shop domain / admin email
 * plus a masked key prefix) — the consumer secret / access token / API key never
 * leave the server.
 *
 * Every read/write runs inside one withTenant transaction (iron rule 2) with a
 * belt-and-suspenders tenant_id predicate (iron rule 4). A cross-tenant id reads
 * as nonexistent under RLS → a uniform 404.
 */
import { catalogConnections, withTenant } from "@chaty/db";
import { decryptCredential, drizzleOperators, encryptCredential } from "@chaty/core";
import { sendJob } from "@chaty/core/queue";
import { z } from "zod";

/** The three §11.2 catalog platforms. `platform` doubles as products.source. */
export const CATALOG_PLATFORMS = ["woocommerce", "shopify", "cscart"] as const;
export type CatalogPlatform = (typeof CATALOG_PLATFORMS)[number];

// ---------------------------------------------------------------------------
// Wire shape (redeclared in the client contract so the browser bundle never
// chains into the pg-backed modules). NEVER carries a raw credential.
// ---------------------------------------------------------------------------

export interface CatalogConnectionView {
  id: string;
  platform: CatalogPlatform;
  /** active | failed | disabled — `failed` raises the §11.2 failed-sync banner */
  status: string;
  /** store currency the last sync stamped (null pre-first-sync) */
  currency: string | null;
  /** stamp of the last clean full sync */
  lastSyncAt: string | null;
  createdAt: string | null;
  /** MASKED, secret-free recognizers (store URL / shop / admin email + masked key) */
  credentialHint: Record<string, string>;
}

function toIso(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

/** Show only a short prefix of an identifier-ish key; never the full value. */
function maskKey(value: unknown): string {
  const s = typeof value === "string" ? value : "";
  if (s === "") return "•••";
  return `${s.slice(0, 6)}…`;
}

/**
 * Derive a MASKED, secret-free hint from decrypted credentials. The pure secrets
 * (consumerSecret, accessToken, apiKey) are NEVER included — only the public
 * store identifiers and a masked key prefix.
 */
function maskCatalogCredentials(
  platform: CatalogPlatform,
  creds: Record<string, unknown> | null,
): Record<string, string> {
  if (creds === null) return { status: "unreadable" };
  const str = (k: string): string => (typeof creds[k] === "string" ? (creds[k] as string) : "");
  if (platform === "woocommerce") {
    return { storeUrl: str("storeUrl"), consumerKey: maskKey(creds["consumerKey"]) };
  }
  if (platform === "shopify") {
    return { shop: str("shop") };
  }
  return { storeUrl: str("storeUrl"), adminEmail: str("adminEmail") };
}

function decryptOrNull(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function listCatalogConnections(
  tenantId: string,
): Promise<CatalogConnectionView[]> {
  const rows = await withTenant(tenantId, async (tx) => {
    const { eq, sql } = drizzleOperators();
    return tx
      .select({
        id: catalogConnections.id,
        platform: catalogConnections.platform,
        status: catalogConnections.status,
        currency: catalogConnections.currency,
        lastSyncAt: catalogConnections.lastSyncAt,
        createdAt: catalogConnections.createdAt,
        credentials: catalogConnections.credentials,
      })
      .from(catalogConnections)
      .where(eq(catalogConnections.tenantId, tenantId))
      .orderBy(sql`${catalogConnections.createdAt} desc`);
  });
  return rows
    .filter((r): r is typeof r & { platform: CatalogPlatform } =>
      (CATALOG_PLATFORMS as readonly string[]).includes(r.platform),
    )
    .map((r) => ({
      id: r.id,
      platform: r.platform,
      status: r.status,
      currency: r.currency,
      lastSyncAt: toIso(r.lastSyncAt),
      createdAt: toIso(r.createdAt),
      credentialHint: maskCatalogCredentials(r.platform, decryptOrNull(r.credentials)),
    }));
}

/** Light ownership read (no decryption) for the sync/disconnect endpoints. */
async function getConnectionMeta(
  tenantId: string,
  connectionId: string,
): Promise<{ id: string; platform: CatalogPlatform; status: string } | null> {
  if (!z.uuid().safeParse(connectionId).success) return null;
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        id: catalogConnections.id,
        platform: catalogConnections.platform,
        status: catalogConnections.status,
      })
      .from(catalogConnections)
      .where(
        and(eq(catalogConnections.id, connectionId), eq(catalogConnections.tenantId, tenantId)),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    if (!(CATALOG_PLATFORMS as readonly string[]).includes(row.platform)) return null;
    return { id: row.id, platform: row.platform as CatalogPlatform, status: row.status };
  });
}

// ---------------------------------------------------------------------------
// Connect — one discriminated body per platform
// ---------------------------------------------------------------------------

const woocommerceConnectSchema = z.object({
  platform: z.literal("woocommerce"),
  storeUrl: z.url(),
  consumerKey: z.string().trim().min(1),
  consumerSecret: z.string().trim().min(1),
});
const shopifyConnectSchema = z.object({
  platform: z.literal("shopify"),
  shop: z.string().trim().min(1),
  accessToken: z.string().trim().min(1),
});
const cscartConnectSchema = z.object({
  platform: z.literal("cscart"),
  storeUrl: z.url(),
  adminEmail: z.email(),
  apiKey: z.string().trim().min(1),
});

export const connectCatalogSchema = z.discriminatedUnion("platform", [
  woocommerceConnectSchema,
  shopifyConnectSchema,
  cscartConnectSchema,
]);
export type ConnectCatalogInput = z.infer<typeof connectCatalogSchema>;

/** Normalize a shop domain: strip scheme/trailing slash so `x.myshopify.com` is stable. */
function normalizeShop(shop: string): string {
  return shop
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function credentialsFor(input: ConnectCatalogInput): Record<string, unknown> {
  if (input.platform === "woocommerce") {
    return {
      storeUrl: input.storeUrl.replace(/\/+$/, ""),
      consumerKey: input.consumerKey,
      consumerSecret: input.consumerSecret,
    };
  }
  if (input.platform === "shopify") {
    return { shop: normalizeShop(input.shop), accessToken: input.accessToken };
  }
  return { storeUrl: input.storeUrl.replace(/\/+$/, ""), adminEmail: input.adminEmail, apiKey: input.apiKey };
}

/**
 * Connect (or reconnect) a store. ONE per (tenant, platform): a reconnect
 * rotates the encrypted credentials on the existing row and clears any failed
 * state, rather than colliding on the unique index. Returns the connection id.
 */
export async function connectCatalog(
  tenantId: string,
  raw: unknown,
): Promise<{ id: string; platform: CatalogPlatform }> {
  const input = connectCatalogSchema.parse(raw);
  const cipher = encryptCredential(credentialsFor(input));
  const id = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const existing = await tx
      .select({ id: catalogConnections.id })
      .from(catalogConnections)
      .where(
        and(eq(catalogConnections.tenantId, tenantId), eq(catalogConnections.platform, input.platform)),
      )
      .limit(1);
    if (existing[0]) {
      await tx
        .update(catalogConnections)
        .set({ credentials: cipher, status: "active" })
        .where(eq(catalogConnections.id, existing[0].id));
      return existing[0].id;
    }
    const [created] = await tx
      .insert(catalogConnections)
      .values({ tenantId, platform: input.platform, credentials: cipher, status: "active" })
      .returning({ id: catalogConnections.id });
    if (!created) throw new Error("connectCatalog: INSERT returned no row");
    return created.id;
  });
  return { id, platform: input.platform };
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

/** Delete the connection row. Returns false when missing/foreign (→ uniform 404). */
export async function disconnectCatalog(
  tenantId: string,
  connectionId: string,
): Promise<boolean> {
  if (!z.uuid().safeParse(connectionId).success) return false;
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const deleted = await tx
      .delete(catalogConnections)
      .where(
        and(eq(catalogConnections.id, connectionId), eq(catalogConnections.tenantId, tenantId)),
      )
      .returning({ id: catalogConnections.id });
    return deleted.length > 0;
  });
}

// ---------------------------------------------------------------------------
// Sync now (enqueue) — SPEC §11.2 "Sync now" button
// ---------------------------------------------------------------------------

/** Injectable enqueue seam: defaults to the real pg-boss producer; tests pass a spy. */
export type SendSyncJob = (
  payload: {
    tenantId: string;
    connectionId: string;
    platform: CatalogPlatform;
    trigger: "manual";
  },
  options?: { singletonKey?: string },
) => Promise<string | null>;

const defaultSendSyncJob: SendSyncJob = (payload, options) =>
  sendJob("sync", payload, options);

export type EnqueueSyncResult =
  | { ok: true; jobId: string | null; platform: CatalogPlatform }
  | { ok: false; error: "not_found" };

/**
 * Enqueue one manual full sync for a connection. Verifies ownership first (a
 * foreign/missing id → not_found → 404) so a tenant can only sync its own store.
 *
 * CONCURRENCY (§11.2): the job is keyed with a pg-boss singletonKey of the
 * connection id so a manual "Sync now" coalesces with an already-queued nightly
 * sync for the SAME connection instead of running as a second, concurrent full
 * sync — two syncs racing the same store hit a findExisting→createProduct TOCTOU
 * that flips the connection to a spurious `failed`. When a job for this key is
 * already queued, the send is deduplicated (returns a null jobId) rather than
 * enqueuing a duplicate. (syncCatalog itself is also hardened to treat a raced
 * unique-violation as a benign concurrent create; see @chaty/core catalog/sync.)
 */
export async function enqueueCatalogSync(
  tenantId: string,
  connectionId: string,
  send: SendSyncJob = defaultSendSyncJob,
): Promise<EnqueueSyncResult> {
  const meta = await getConnectionMeta(tenantId, connectionId);
  if (!meta) return { ok: false, error: "not_found" };
  const jobId = await send(
    {
      tenantId,
      connectionId: meta.id,
      platform: meta.platform,
      trigger: "manual",
    },
    { singletonKey: meta.id },
  );
  return { ok: true, jobId, platform: meta.platform };
}
