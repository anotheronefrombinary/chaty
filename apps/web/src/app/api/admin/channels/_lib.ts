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
  disconnectTelegramChannel,
  drizzleOperators,
  encryptCredential,
  type ConnectTelegramDeps,
} from "@chaty/core";
import { z } from "zod";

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

/** Returns false when the id is missing/foreign for this tenant (→ uniform 404). */
export async function disconnectChannel(
  tenantId: string,
  connectionId: string,
  deps: ConnectChannelDeps = {},
): Promise<boolean> {
  if (!z.uuid().safeParse(connectionId).success) return false;

  const platform = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ platform: channelConnections.platform })
      .from(channelConnections)
      .where(
        and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)),
      )
      .limit(1);
    return rows[0]?.platform ?? null;
  });
  if (platform === null) return false;

  if (platform === "telegram") {
    // @chaty/core detaches the webhook (best-effort) and marks the row disabled,
    // keeping it so conversation history stays attributable.
    const res = await disconnectTelegramChannel(tenantId, connectionId, deps.telegram ?? {});
    return res.ok;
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
