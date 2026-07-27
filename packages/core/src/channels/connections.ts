/**
 * Core channel_connections read/write helpers (SPEC §11.1 / §14.6, SP1 —
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §6,
 * SHARED CONTRACT v2 C4/C5).
 *
 * The generic persistence layer the Meta/WhatsApp Embedded-Signup completion
 * functions (packages/core/src/channels/meta-connect.ts, .../whatsapp/signup.ts)
 * write through: one encrypted row per MESSAGING ENDPOINT (a Page yields up to
 * two rows — messenger externalRef=page_id, instagram externalRef=ig business
 * account id, both sharing the Page token; WhatsApp yields one row
 * externalRef=phone_number_id). Every write opens its own withTenant
 * transaction (iron rule 2); a hand-written tenant_id predicate rides along RLS
 * (iron rule 4).
 *
 * §14.6 SECURITY: the CALLER (the Task 4/5 completion functions) builds
 * `ConnectedEndpoint.credentials` ALREADY shaped exactly as the EXISTING send
 * adapters decrypt and validate — metaChannelCredentialsSchema (messenger/meta.ts:
 * {pageId, pageAccessToken, igId?}) for messenger/instagram, whatsappCredentialsSchema
 * (whatsapp/adapter.ts: {accessToken, phoneNumberId}) for whatsapp.
 * upsertChannelConnection's only job on the credentials side is to VALIDATE
 * that shape (`.parse()` — throws, writing nothing, if it's wrong) and encrypt
 * it with encryptCredential (AES-256-GCM). This keeps MetaChannelAdapter.
 * sendMessage / WhatsAppChannelAdapter unchanged: SP1 does not touch the
 * inbound/send path, only how a row gets created (design §4: "webhooks now
 * arrive → resolveChannelConnection routes to the right tenant/row
 * (unchanged)"). An `instagram` endpoint's credentials MUST carry `pageId`
 * (the linked Facebook Page id) — sendMessage itself only reads
 * pageAccessToken, but metaChannelCredentialsSchema still requires the field,
 * and a later disconnect needs the real Page id to unsubscribe the right asset.
 *
 * Telegram is OUT of scope here — it keeps its own dedicated connect flow
 * (telegram/connect.ts: connectTelegramChannel/disconnectTelegramChannel), so
 * this module's platform type is deliberately narrower than ChannelPlatform.
 *
 * Status vocabulary (text column, no DB enum — design §3/§6, C9): active |
 * pending_review | needs_reauth | disabled | failed (`pending_review` is the
 * pre-existing legacy manual-paste marker — this module never writes a bare
 * "pending"). active+pending_review+needs_reauth count toward the tenant's
 * maxChannels plan limit (design §3); disabled+failed do not —
 * activeConnectionCount is that count (the fix for the "counts everything
 * forever" lockout bug the call site, packages/core/src/plans/entitlements.ts
 * countChannels, carries today). A `ConnectedEndpoint` (what a completion
 * function returns and upsertChannelConnection consumes) can only ever be
 * "active" or "failed" — pending_review/needs_reauth/disabled are written by
 * other paths (legacy manual-paste, markNeedsReauth, disconnectChannelConnection).
 *
 * Upsert is a single atomic `insert ... onConflictDoUpdate` (C5) targeting the
 * PARTIAL unique index channel_connections_ref_idx (`tenant_id, platform,
 * external_ref` where `external_ref is not null`) — two concurrent connects
 * for the same endpoint race safely into one row instead of a raw Postgres
 * unique-violation.
 */
import { channelConnections, withTenant } from "@chaty/db";
import { encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { metaChannelCredentialsSchema, type MetaChannelCredentials } from "./messenger/meta";
import type { ChannelPlatform } from "./types";
import { whatsappCredentialsSchema, type WhatsAppCredentials } from "./whatsapp/adapter";

/** SP1's generic upsert only ever writes Meta/WhatsApp endpoints — telegram keeps its own dedicated connect flow. */
export type MetaWhatsAppPlatform = Extract<ChannelPlatform, "whatsapp" | "messenger" | "instagram">;

/** The DB column's full status vocabulary (design §3/§6, C9) — channel_connections.status stays a plain text column. */
export type ChannelConnectionStatus = "active" | "pending_review" | "needs_reauth" | "disabled" | "failed";

/** Statuses that count toward the tenant's maxChannels plan limit (design §3, C9). */
export const ACTIVE_CHANNEL_STATUSES: readonly ChannelConnectionStatus[] = [
  "active",
  "pending_review",
  "needs_reauth",
];

/**
 * One messaging-endpoint row (SHARED CONTRACT v2 C4) — the return type of both
 * completeMetaConnect (Task 4) and completeWhatsAppConnect (Task 5), and the
 * input type of upsertChannelConnection. Covers Meta AND WhatsApp; there is no
 * separate narrower row type anywhere else in SP1.
 */
export interface ConnectedEndpoint {
  platform: MetaWhatsAppPlatform;
  /** The messaging endpoint's stable public handle: phone_number_id | page_id | ig business account id. */
  externalRef: string;
  /**
   * ALREADY shaped exactly per-platform by the caller (C3): `{pageId,
   * pageAccessToken}` (messenger), `{pageId, pageAccessToken, igId}`
   * (instagram), `{accessToken, phoneNumberId}` (whatsapp). Validated here
   * with the same zod schema the send adapters use before it is encrypted.
   */
  credentials: Record<string, unknown>;
  /**
   * Absolute token expiry, or `null` for a non-expiring token. C6: a Page
   * token derived from the long-lived FB user token does not carry its own
   * expiry (and cannot be refreshed with fb_exchange_token); WhatsApp
   * Embedded-Signup tokens are likewise non-expiring here — so every SP1
   * connect row is written with `expiresAt: null`. ALWAYS present (never
   * omitted) so a caller cannot forget it.
   */
  expiresAt: Date | null;
  /**
   * Non-secret metadata (asset display name, waba_id, linked ig id,
   * subscribed_at, page name, and — on a C7 per-endpoint failure — `error`).
   */
  metadata: Record<string, unknown>;
  /** Per-endpoint outcome (C7) — only what a completion function can determine; the DB's broader vocabulary is written elsewhere. */
  status: "active" | "failed";
}

/**
 * Validate `credentials` against the platform's EXISTING adapter zod schema
 * (see module doc) — never writes a row an adapter cannot later parse. Throws
 * when a platform's required field (e.g. an instagram endpoint's `pageId`) is
 * missing.
 */
function validatedCredentials(
  platform: MetaWhatsAppPlatform,
  credentials: Record<string, unknown>,
): WhatsAppCredentials | MetaChannelCredentials {
  switch (platform) {
    case "whatsapp":
      return whatsappCredentialsSchema.parse(credentials);
    case "messenger":
    case "instagram":
      return metaChannelCredentialsSchema.parse(credentials);
    default: {
      const exhaustive: never = platform;
      throw new Error(`upsertChannelConnection: unsupported platform ${String(exhaustive)}`);
    }
  }
}

/**
 * Upsert one channel_connections row by (tenant, platform, external_ref) —
 * ATOMIC (C5): a single insert with onConflictDoUpdate targeting the partial
 * unique index, so reconnecting the same endpoint rotates the encrypted
 * credentials/metadata/status/expiry in place rather than racing into a
 * duplicate-row error. Returns the row id (a bare string — never `{id}`).
 */
export async function upsertChannelConnection(tenantId: string, endpoint: ConnectedEndpoint): Promise<string> {
  const validated = validatedCredentials(endpoint.platform, endpoint.credentials);
  const cipher = encryptCredential(validated);

  return withTenant(tenantId, async (tx) => {
    const { sql } = drizzleOperators();
    const [row] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform: endpoint.platform,
        credentials: cipher,
        externalRef: endpoint.externalRef,
        status: endpoint.status,
        metadata: endpoint.metadata,
        expiresAt: endpoint.expiresAt,
      })
      .onConflictDoUpdate({
        target: [channelConnections.tenantId, channelConnections.platform, channelConnections.externalRef],
        targetWhere: sql`external_ref is not null`,
        set: {
          credentials: cipher,
          status: endpoint.status,
          metadata: endpoint.metadata,
          expiresAt: endpoint.expiresAt,
        },
      })
      .returning({ id: channelConnections.id });
    if (!row) throw new Error("upsertChannelConnection: insert/onConflictDoUpdate returned no row");
    return row.id;
  });
}

/**
 * Disconnect: set status='disabled'. Keeps the row (conversation history stays
 * attributable; a later reconnect re-activates it) — the caller (the SP1 web
 * route) unsubscribes on the Graph side FIRST, then calls this. Returns false
 * when the id is missing/foreign for this tenant (→ uniform 404), never
 * throws on a not-found id. Named `disconnectChannelConnection` (not
 * `disconnectChannel`) so it does not collide in spirit with the web-layer's
 * own `disconnectChannel` in apps/web/src/app/api/admin/channels/_lib.ts —
 * that Task-9-owned function reimplements this same update inline and does
 * NOT call this helper (it has its own Graph-unsubscribe orchestration first).
 */
export async function disconnectChannelConnection(tenantId: string, id: string): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const updated = await tx
      .update(channelConnections)
      .set({ status: "disabled" satisfies ChannelConnectionStatus })
      .where(and(eq(channelConnections.id, id), eq(channelConnections.tenantId, tenantId)))
      .returning({ id: channelConnections.id });
    return updated.length > 0;
  });
}

/**
 * Count of this tenant's channel_connections rows in an active|pending_review|
 * needs_reauth status — the maxChannels plan-limit counter (design §3, C9): a
 * disconnected/failed row must NOT keep counting against the limit forever.
 */
export async function activeConnectionCount(tenantId: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq, inArray, sql } = drizzleOperators();
    const rows = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, tenantId),
          inArray(channelConnections.status, [...ACTIVE_CHANNEL_STATUSES]),
        ),
      );
    return Number(rows[0]?.n ?? 0);
  });
}

/**
 * Flip a connection to `needs_reauth` (Graph error 190 / invalid token, from
 * the token-refresh sweep — Task 6/C8) so the admin panel can surface a
 * Reconnect prompt. A no-op — never throws — when the id is missing/foreign
 * for this tenant (mirrors disconnectChannelConnection's uniform-404 posture,
 * just without a boolean signal since Task 6's sweep never inspects it).
 */
export async function markNeedsReauth(tenantId: string, id: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(channelConnections)
      .set({ status: "needs_reauth" satisfies ChannelConnectionStatus })
      .where(and(eq(channelConnections.id, id), eq(channelConnections.tenantId, tenantId)));
  });
}
