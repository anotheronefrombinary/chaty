/**
 * Server-side service for the admin customer-channel connections (SPEC §11.1 /
 * §14.6 / §15.2 "Integrations → channels"). Not a route file — holds the
 * tenant-scoped logic the thin route handlers ride over, and is the unit under
 * test in channels.test.ts (so it must NOT import the `@/lib/guard` path alias).
 *
 * What it owns:
 *   - Telegram (customer-facing, LIVE): delegates to @chaty/core
 *     connectTelegramChannel — paste a BotFather token → validated live via
 *     getMe → stored ENCRYPTED (§14.6) → setWebhook points the bot at
 *     /webhooks/telegram/<connectionId>. Reconnect is idempotent per bot.
 *   - WhatsApp / Messenger / Instagram (DORMANT — blocked on Meta App Review):
 *     the tenant's page/number credentials are stored ENCRYPTED and the row is
 *     stamped `pending_review` so resolveChannelConnection treats it as a clean
 *     no-op until the gate lifts. The adapters exist but stay dormant.
 *
 * §14.6 SECURITY: credentials are ENCRYPTED at rest with the AES-256-GCM helper
 * (encryptCredential) — the DB never sees plaintext, this module never logs it,
 * and NOTHING here ever returns a decrypted secret to the client. The list view
 * carries only the platform's PUBLIC handle (external_ref: bot username /
 * phone_number_id / page_id) and status — never the credential column.
 *
 * Every read/write runs inside one withTenant transaction (iron rule 2) with a
 * belt-and-suspenders tenant_id predicate (iron rule 4). A cross-tenant id reads
 * as nonexistent under RLS → a uniform 404 (never "not yours").
 */
import { channelConnections, withTenant } from "@chaty/db";
import {
  connectTelegramChannel,
  decryptCredential,
  disconnectTelegramChannel,
  drizzleOperators,
  encryptCredential,
  HttpMetaGraphClient,
  MetaGraphError,
  type ConnectTelegramDeps,
  type MetaGraphClient,
} from "@chaty/core";
import { z } from "zod";
// RELATIVE import, not the `@/lib/log` alias. Whole-branch review fix (item
// 7b — stale comment): this used to say the vitest runner couldn't resolve
// `@/` aliases, which is no longer true — apps/web/vitest.config.ts DOES
// resolve "@/*" (an alias SP1 task 9 added for channels-api.test.ts's VALUE
// import of `@/lib/api`), so a `@/lib/log` import would work fine here too.
// It stays relative purely to match the style of every sibling _lib.ts
// (webhooks/telegram, /whatsapp, /meta, /stripe), which import the logger
// the same relative way.
import { createLogger, LOG_SOURCE } from "../../../../lib/log";

const log = createLogger(LOG_SOURCE.channelMeta);

/** The four §11.1 customer channels. */
export const CHANNEL_PLATFORMS = ["telegram", "whatsapp", "messenger", "instagram"] as const;
export type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];

/**
 * WhatsApp/Messenger/Instagram are blocked on Meta App Review (founder task):
 * their rows are stored `pending_review` so the inbound webhook (which only acts
 * on status==='active') is a clean no-op until the gate lifts.
 */
export const CHANNEL_STATUS_PENDING = "pending_review";

/** True for the channels that ship dormant behind the Meta review gate. */
export function isDormantChannel(platform: ChannelPlatform): boolean {
  return platform !== "telegram";
}

// ---------------------------------------------------------------------------
// Wire shape (redeclared in the client contract so the browser bundle never
// chains into the pg-backed modules). NEVER carries a credential.
// ---------------------------------------------------------------------------

export interface ChannelConnectionView {
  id: string;
  platform: ChannelPlatform;
  /** platform PUBLIC handle: bot username | phone_number_id | page_id | ig_id (not a secret) */
  externalRef: string | null;
  /** active | pending_review | disabled | failed */
  status: string;
  /** true when the channel is behind the Meta App Review gate (whatsapp/messenger/instagram) */
  dormant: boolean;
  createdAt: string | null;
}

function toIso(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

// ---------------------------------------------------------------------------
// Read (no decryption — the credential column is never selected)
// ---------------------------------------------------------------------------

export async function listChannelConnections(
  tenantId: string,
): Promise<ChannelConnectionView[]> {
  const rows = await withTenant(tenantId, async (tx) => {
    const { eq, sql } = drizzleOperators();
    return tx
      .select({
        id: channelConnections.id,
        platform: channelConnections.platform,
        externalRef: channelConnections.externalRef,
        status: channelConnections.status,
        createdAt: channelConnections.createdAt,
      })
      .from(channelConnections)
      .where(eq(channelConnections.tenantId, tenantId))
      .orderBy(sql`${channelConnections.createdAt} desc`);
  });
  return rows
    .filter((r): r is typeof r & { platform: ChannelPlatform } =>
      (CHANNEL_PLATFORMS as readonly string[]).includes(r.platform),
    )
    .map((r) => ({
      id: r.id,
      platform: r.platform,
      externalRef: r.externalRef,
      status: r.status,
      dormant: isDormantChannel(r.platform),
      createdAt: toIso(r.createdAt),
    }));
}

// ---------------------------------------------------------------------------
// Connect — one discriminated body per platform
// ---------------------------------------------------------------------------

const telegramConnectSchema = z.object({
  platform: z.literal("telegram"),
  botToken: z.string().trim().min(1),
});
/** Mirrors @chaty/core whatsappCredentialsSchema (the WhatsApp adapter's read shape). */
const whatsappConnectSchema = z.object({
  platform: z.literal("whatsapp"),
  accessToken: z.string().trim().min(1),
  phoneNumberId: z.string().trim().min(1),
});
/** Mirrors @chaty/core metaChannelCredentialsSchema (pageId, pageAccessToken, igId?). */
const messengerConnectSchema = z.object({
  platform: z.literal("messenger"),
  pageId: z.string().trim().min(1),
  pageAccessToken: z.string().trim().min(1),
});
const instagramConnectSchema = z.object({
  platform: z.literal("instagram"),
  pageId: z.string().trim().min(1),
  pageAccessToken: z.string().trim().min(1),
  igId: z.string().trim().min(1),
});

export const connectChannelSchema = z.discriminatedUnion("platform", [
  telegramConnectSchema,
  whatsappConnectSchema,
  messengerConnectSchema,
  instagramConnectSchema,
]);
export type ConnectChannelInput = z.infer<typeof connectChannelSchema>;

export type ConnectChannelResult =
  | { ok: true; connection: ChannelConnectionView }
  | {
      ok: false;
      /** invalid_token_format | unauthorized | bot_username_missing | set_webhook_failed */
      error: string;
      /** short, secret-free detail for the UI */
      detail?: string;
    };

export interface ConnectChannelDeps {
  /** Injected into @chaty/core connectTelegramChannel (tests pass a mock Bot API client). */
  telegram?: ConnectTelegramDeps;
  /** Injected Graph client for Meta-family disconnect unsubscribe (tests pass a mock — no live calls). Defaults to HttpMetaGraphClient. */
  graph?: MetaGraphClient;
}

/**
 * Upsert one non-Telegram (Meta-family) channel row by (tenant, platform,
 * external_ref): reconnecting the same handle rotates the encrypted credentials
 * in place; a new handle inserts. Stored `pending_review` — dormant until Meta
 * App Review lifts. Returns the row id.
 */
async function upsertDormantChannel(
  tenantId: string,
  platform: ChannelPlatform,
  externalRef: string,
  credentials: Record<string, unknown>,
): Promise<string> {
  const cipher = encryptCredential(credentials);
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const existing = await tx
      .select({ id: channelConnections.id })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, tenantId),
          eq(channelConnections.platform, platform),
          eq(channelConnections.externalRef, externalRef),
        ),
      )
      .limit(1);
    if (existing[0]) {
      await tx
        .update(channelConnections)
        .set({ credentials: cipher, status: CHANNEL_STATUS_PENDING })
        .where(eq(channelConnections.id, existing[0].id));
      return existing[0].id;
    }
    const [created] = await tx
      .insert(channelConnections)
      .values({
        tenantId,
        platform,
        credentials: cipher,
        externalRef,
        status: CHANNEL_STATUS_PENDING,
      })
      .returning({ id: channelConnections.id });
    if (!created) throw new Error("upsertDormantChannel: INSERT returned no row");
    return created.id;
  });
}

function viewFor(
  id: string,
  platform: ChannelPlatform,
  externalRef: string | null,
  status: string,
): ChannelConnectionView {
  return { id, platform, externalRef, status, dormant: isDormantChannel(platform), createdAt: null };
}

export async function connectChannel(
  tenantId: string,
  raw: unknown,
  deps: ConnectChannelDeps = {},
): Promise<ConnectChannelResult> {
  const input = connectChannelSchema.parse(raw);

  if (input.platform === "telegram") {
    // LIVE: @chaty/core validates the token (getMe), encrypts, and setWebhook.
    const res = await connectTelegramChannel(
      { tenantId, botToken: input.botToken },
      deps.telegram ?? {},
    );
    if (!res.ok) {
      return { ok: false, error: res.error, ...(res.detail ? { detail: res.detail } : {}) };
    }
    return {
      ok: true,
      connection: viewFor(res.connectionId, "telegram", res.botUsername, "active"),
    };
  }

  if (input.platform === "whatsapp") {
    const id = await upsertDormantChannel(tenantId, "whatsapp", input.phoneNumberId, {
      accessToken: input.accessToken,
      phoneNumberId: input.phoneNumberId,
    });
    return { ok: true, connection: viewFor(id, "whatsapp", input.phoneNumberId, CHANNEL_STATUS_PENDING) };
  }

  // messenger | instagram — one Meta app for both. external_ref is the id Meta
  // puts in the webhook entry[].id: page_id (messenger) or ig_id (instagram).
  const externalRef = input.platform === "instagram" ? input.igId : input.pageId;
  const credentials: Record<string, unknown> = {
    pageId: input.pageId,
    pageAccessToken: input.pageAccessToken,
    ...(input.platform === "instagram" ? { igId: input.igId } : {}),
  };
  const id = await upsertDormantChannel(tenantId, input.platform, externalRef, credentials);
  return { ok: true, connection: viewFor(id, input.platform, externalRef, CHANNEL_STATUS_PENDING) };
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

/** Meta-family platforms whose disconnect must unsubscribe from Graph first (SPEC §10). */
function isMetaFamily(platform: string): platform is "whatsapp" | "messenger" | "instagram" {
  return platform === "whatsapp" || platform === "messenger" || platform === "instagram";
}

/**
 * The credentials object's access-token key, per Meta-family platform (C3 —
 * the SAME shapes upsertChannelConnection validates and writes; identical map
 * to Task 6's token-refresh.ts TOKEN_FIELD, kept local here since this module
 * doesn't otherwise depend on token-refresh.ts). There is NO generic `token`
 * field on any real row — messenger/instagram decrypt to `pageAccessToken`,
 * whatsapp to `accessToken`.
 */
const DISCONNECT_TOKEN_FIELD: Record<"whatsapp" | "messenger" | "instagram", string> = {
  whatsapp: "accessToken",
  messenger: "pageAccessToken",
  instagram: "pageAccessToken",
};

/** Decrypt the row's platform-exact access token (C3), or null on any failure — never throws (mirrors resolve.ts's decryptCreds). */
function decryptToken(platform: "whatsapp" | "messenger" | "instagram", raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    const field = DISCONNECT_TOKEN_FIELD[platform];
    return typeof obj[field] === "string" ? (obj[field] as string) : null;
  } catch {
    return null;
  }
}

/** Read a string field off the (plaintext, non-secret) metadata jsonb column. */
function metaString(metadata: unknown, key: string): string | null {
  if (typeof metadata !== "object" || metadata === null) return null;
  const v = (metadata as Record<string, unknown>)[key];
  return typeof v === "string" ? v : null;
}

/**
 * Best-effort Graph unsubscribe before a Meta-family row is disabled (SPEC §10,
 * C10: disconnect UNSUBSCRIBES, then ALWAYS flips status=disabled — a Graph
 * failure must never strand a row as undeletable). Mirrors Telegram's
 * best-effort deleteWebhook: a failure here (already-revoked token, network
 * blip, client construction failing on a missing env var, or a row whose
 * credentials never carried the platform's token field at all) does NOT
 * throw out of this function — it's logged secret-free (platform + externalRef
 * only, NEVER the token) and swallowed, so the caller (disconnectChannel)
 * unconditionally proceeds to disable the row regardless of what happened here.
 */
async function unsubscribeMetaFamily(
  platform: "whatsapp" | "messenger" | "instagram",
  externalRef: string | null,
  credentials: unknown,
  metadata: unknown,
  graph: MetaGraphClient | undefined,
): Promise<void> {
  const token = decryptToken(platform, credentials);
  if (!token) return; // never-subscribed / malformed credentials — nothing to unsubscribe

  try {
    const client = graph ?? new HttpMetaGraphClient();
    if (platform === "whatsapp") {
      // Whole-branch review fix (item 7a): externalRef is the phoneNumberId
      // for a whatsapp row, NEVER a wabaId — it must not be used as a
      // fallback here. This is not dead code: every legacy manual-paste
      // whatsapp row (connectChannel's whatsapp branch, above) writes
      // metadata: {} (no wabaId), so the old `?? externalRef` fallback fired
      // for EVERY such row and issued a malformed
      // DELETE /{phoneNumberId}/subscribed_apps Graph call with the
      // merchant's live token. A row with no metadata.wabaId simply has
      // nothing to unsubscribe (same posture as a missing token, above).
      const wabaId = metaString(metadata, "wabaId");
      if (wabaId) await client.unsubscribeWabaApp(wabaId, token);
      return;
    }
    // messenger: external_ref IS the page id. instagram: the owning page id
    // lives in metadata.pageId (the counterpart to messenger's linked-ig-id) —
    // subscribed_apps rides on the Page for both (design §4/§10).
    const pageId = platform === "messenger" ? externalRef : metaString(metadata, "pageId");
    if (pageId) await client.unsubscribePageApp(pageId, token);
  } catch (err) {
    // C10: best-effort — never throws out of here; the row is disabled
    // regardless (see disconnectChannel). Trust boundary (mirrors the fix
    // already applied in meta-connect.ts's C7 per-Page failure path): only a
    // MetaGraphError's `.message` is CONTRACTUALLY secret-free (./meta-graph's
    // own docstring) — any other thrown value (e.g. a raw network/fetch
    // failure, or anything a future graph implementation might throw)
    // collapses to a fixed, secret-free reason code instead of being logged
    // verbatim via errorFields().
    log.warn("meta_unsubscribe_failed", {
      platform,
      externalRef,
      reason: err instanceof MetaGraphError ? err.message : "graph_unsubscribe_error",
    });
  }
}

/** The Page id a messenger/instagram row's Graph subscription rides on (see unsubscribeMetaFamily's own comment) — messenger: its own external_ref; instagram: metadata.pageId. */
function metaFamilyPageId(
  platform: "messenger" | "instagram",
  externalRef: string | null,
  metadata: unknown,
): string | null {
  return platform === "messenger" ? externalRef : metaString(metadata, "pageId");
}

/**
 * Whole-branch review fix (item 2): a messenger row and its linked instagram
 * row (same Page) share ONE Graph `subscribed_apps` subscription (design
 * §4/§10 — see unsubscribeMetaFamily's own comment). Disconnecting either one
 * used to call unsubscribePageApp on that Page unconditionally, so the
 * SURVIVING sibling row stayed status='active' ("Live" in the panel) while
 * silently receiving no webhooks forever. Before unsubscribing, check for a
 * sibling row on the SAME Page (the other of {messenger, instagram}) that is
 * still non-disabled — if one exists, the Graph subscription must stay up for
 * it, so the caller skips the unsubscribe call (the row being disconnected
 * still ALWAYS ends status='disabled' regardless — C10, unaffected by this
 * check). WhatsApp has no such sibling (it subscribes at the WABA level, not
 * the Page level) — callers only invoke this for messenger/instagram.
 */
async function hasLiveSiblingOnPage(
  tenantId: string,
  platform: "messenger" | "instagram",
  pageId: string,
  excludeId: string,
): Promise<boolean> {
  const siblingPlatform = platform === "messenger" ? "instagram" : "messenger";
  return withTenant(tenantId, async (tx) => {
    const { and, eq, ne } = drizzleOperators();
    const rows = await tx
      .select({ externalRef: channelConnections.externalRef, metadata: channelConnections.metadata })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.tenantId, tenantId),
          eq(channelConnections.platform, siblingPlatform),
          ne(channelConnections.id, excludeId),
          ne(channelConnections.status, "disabled"),
        ),
      );
    return rows.some((r) => metaFamilyPageId(siblingPlatform, r.externalRef, r.metadata) === pageId);
  });
}

/** Returns false when the id is missing/foreign for this tenant (→ uniform 404). */
export async function disconnectChannel(
  tenantId: string,
  connectionId: string,
  deps: ConnectChannelDeps = {},
): Promise<boolean> {
  if (!z.uuid().safeParse(connectionId).success) return false;

  const row = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        platform: channelConnections.platform,
        externalRef: channelConnections.externalRef,
        credentials: channelConnections.credentials,
        metadata: channelConnections.metadata,
      })
      .from(channelConnections)
      .where(
        and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)),
      )
      .limit(1);
    return rows[0] ?? null;
  });
  if (row === null) return false;

  const platform = row.platform;
  if (platform === "telegram") {
    // @chaty/core detaches the webhook (best-effort) and marks the row disabled,
    // keeping it so conversation history stays attributable.
    const res = await disconnectTelegramChannel(tenantId, connectionId, deps.telegram ?? {});
    return res.ok;
  }

  if (isMetaFamily(platform)) {
    // Item 2: messenger/instagram share one Page subscription — skip the
    // Graph unsubscribe when a non-disabled sibling row on the same Page
    // still needs it (see hasLiveSiblingOnPage). whatsapp has no sibling.
    let skipUnsubscribe = false;
    if (platform === "messenger" || platform === "instagram") {
      const pageId = metaFamilyPageId(platform, row.externalRef, row.metadata);
      if (pageId) {
        skipUnsubscribe = await hasLiveSiblingOnPage(tenantId, platform, pageId, connectionId);
      }
    }
    if (!skipUnsubscribe) {
      await unsubscribeMetaFamily(platform, row.externalRef, row.credentials, row.metadata, deps.graph);
    }
  }

  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(channelConnections)
      .set({ status: "disabled" })
      .where(
        and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)),
      );
  });
  return true;
}
