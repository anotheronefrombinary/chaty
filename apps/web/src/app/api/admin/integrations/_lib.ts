/**
 * Server-side service for the admin Integrations surface (SPEC §11.3 / §14.4 /
 * §15.2 "Integrations"). Not a route file — holds the tenant-scoped query logic
 * the thin route handlers ride over, and is the unit under test in
 * integrations.test.ts (so it must NOT import the @/lib/guard path alias).
 *
 * Covers: the add-@PlatformBot member-linking deep link (one-time nonce), the
 * notification_routes management (group/topic picker + per-event routing), and
 * the Google Sheets connect flow (share the service-account email → append rows).
 * Every read/write runs inside one withTenant transaction (iron rule 2) with a
 * belt-and-suspenders tenant_id predicate (iron rule 4).
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  notificationRoutes,
  telegramLinkNonces,
  withTenant,
} from "@chaty/db";
import {
  drizzleOperators,
  sheetsServiceAccountEmail,
  telegramBotToken,
  telegramBotUsername,
  telegramWebhookSecret,
} from "@chaty/core";

const NONCE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const NOTIFY_EVENTS = ["handoff", "new_order", "low_credits"] as const;
const NOTIFY_CHANNELS = ["telegram", "email", "sheets"] as const;

// ---------------------------------------------------------------------------
// Wire shapes (redeclared in the client contract so the browser bundle never
// chains into the pg-backed modules)
// ---------------------------------------------------------------------------

export interface NotificationRouteView {
  id: string;
  event: string;
  channel: string;
  target: Record<string, unknown>;
  createdAt: string | null;
}

export interface IntegrationsStatus {
  telegram: {
    /** @BotUsername for the t.me deep link (TELEGRAM_BOT_USERNAME). */
    botUsername: string | null;
    /** true when TELEGRAM_BOT_TOKEN is set (live sends possible). */
    configured: boolean;
    /** true when TELEGRAM_WEBHOOK_SECRET is set (webhook verifiable). */
    webhookSecretSet: boolean;
    routes: NotificationRouteView[];
  };
  sheets: {
    /** The email the tenant shares their spreadsheet with (or null when unset). */
    serviceAccountEmail: string | null;
    configured: boolean;
    routes: NotificationRouteView[];
  };
  email: {
    routes: NotificationRouteView[];
  };
}

function toIso(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

function asTarget(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function listNotificationRoutes(
  tenantId: string,
): Promise<NotificationRouteView[]> {
  const rows = await withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    return tx
      .select({
        id: notificationRoutes.id,
        event: notificationRoutes.event,
        channel: notificationRoutes.channel,
        target: notificationRoutes.target,
        createdAt: notificationRoutes.createdAt,
      })
      .from(notificationRoutes)
      .where(eq(notificationRoutes.tenantId, tenantId));
  });
  return rows.map((r) => ({
    id: r.id,
    event: r.event,
    channel: r.channel,
    target: asTarget(r.target),
    createdAt: toIso(r.createdAt),
  }));
}

export async function getIntegrationsStatus(
  tenantId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<IntegrationsStatus> {
  const routes = await listNotificationRoutes(tenantId);
  return {
    telegram: {
      botUsername: telegramBotUsername(env) ?? null,
      configured: telegramBotToken(env) !== undefined,
      webhookSecretSet: telegramWebhookSecret(env) !== undefined,
      routes: routes.filter((r) => r.channel === "telegram"),
    },
    sheets: {
      serviceAccountEmail: sheetsServiceAccountEmail(env) ?? null,
      configured: sheetsServiceAccountEmail(env) !== undefined,
      routes: routes.filter((r) => r.channel === "sheets"),
    },
    email: {
      routes: routes.filter((r) => r.channel === "email"),
    },
  };
}

// ---------------------------------------------------------------------------
// Telegram member-linking deep link (SPEC §11.3)
// ---------------------------------------------------------------------------

export interface MintLinkResult {
  nonce: string;
  /** t.me/<bot>?start=<nonce> — null when TELEGRAM_BOT_USERNAME is unset. */
  deepLink: string | null;
  expiresAt: string;
}

/**
 * Mint a one-time nonce binding the current member's Telegram account on
 * `/start`. Stored server-side against (tenant, member) with a short expiry and
 * consumed on first use (§11.3) — a leaked/replayed link cannot rebind.
 */
export async function mintTelegramLinkNonce(
  tenantId: string,
  memberUserId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<MintLinkResult> {
  const nonce = randomBytes(24).toString("base64url"); // ~32 chars ≤ 64-char cap
  const expiresAt = new Date(Date.now() + NONCE_TTL_MS);
  await withTenant(tenantId, async (tx) => {
    await tx.insert(telegramLinkNonces).values({
      nonce,
      tenantId,
      tenantMemberUserId: memberUserId,
      expiresAt,
    });
  });
  const username = telegramBotUsername(env);
  return {
    nonce,
    deepLink: username ? `https://t.me/${username}?start=${nonce}` : null,
    expiresAt: expiresAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// notification_routes management (§14.4)
// ---------------------------------------------------------------------------

const telegramTargetSchema = z.object({
  chat_id: z.union([z.number(), z.string().min(1)]),
  message_thread_id: z.number().int().optional(),
  chat_title: z.string().optional(),
});
const emailTargetSchema = z.object({ email: z.email() });
const sheetsTargetSchema = z.object({
  spreadsheet_id: z.string().min(1),
  sheet_name: z.string().min(1).optional(),
});

export const upsertRouteSchema = z
  .object({
    event: z.enum(NOTIFY_EVENTS),
    channel: z.enum(NOTIFY_CHANNELS),
    target: z.record(z.string(), z.unknown()),
  })
  .superRefine((val, ctx) => {
    const shape =
      val.channel === "telegram"
        ? telegramTargetSchema
        : val.channel === "email"
          ? emailTargetSchema
          : sheetsTargetSchema;
    const res = shape.safeParse(val.target);
    if (!res.success) {
      ctx.addIssue({ code: "custom", message: `invalid target for channel ${val.channel}` });
    }
  });
export type UpsertRouteInput = z.infer<typeof upsertRouteSchema>;

/**
 * Create or update a route by its (event, channel) uniqueness. For telegram the
 * `message_thread_id` picker merges over any existing target (so setting a topic
 * doesn't drop the chat_id, and vice-versa).
 */
export async function upsertNotificationRoute(
  tenantId: string,
  input: UpsertRouteInput,
): Promise<NotificationRouteView> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const existing = await tx
      .select({ id: notificationRoutes.id, target: notificationRoutes.target })
      .from(notificationRoutes)
      .where(
        and(
          eq(notificationRoutes.tenantId, tenantId),
          eq(notificationRoutes.event, input.event),
          eq(notificationRoutes.channel, input.channel),
        ),
      )
      .limit(1);
    const merged = { ...asTarget(existing[0]?.target), ...input.target };
    if (existing[0]) {
      const [row] = await tx
        .update(notificationRoutes)
        .set({ target: merged })
        .where(eq(notificationRoutes.id, existing[0].id))
        .returning();
      return view(row!);
    }
    const [row] = await tx
      .insert(notificationRoutes)
      .values({ tenantId, event: input.event, channel: input.channel, target: merged })
      .returning();
    return view(row!);
  });
}

/** Returns false when the id is missing/foreign (→ uniform 404). */
export async function deleteNotificationRoute(
  tenantId: string,
  id: string,
): Promise<boolean> {
  if (!z.uuid().safeParse(id).success) return false;
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const deleted = await tx
      .delete(notificationRoutes)
      .where(and(eq(notificationRoutes.id, id), eq(notificationRoutes.tenantId, tenantId)))
      .returning({ id: notificationRoutes.id });
    return deleted.length > 0;
  });
}

// ---------------------------------------------------------------------------
// Google Sheets connect (§11.3)
// ---------------------------------------------------------------------------

/** Accept a raw spreadsheet id OR a full docs.google.com URL. */
export function extractSpreadsheetId(input: string): string | null {
  const trimmed = input.trim();
  const m = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (m) return m[1]!;
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
  return null;
}

export const connectSheetsSchema = z.object({
  spreadsheet: z.string().min(1),
  sheetName: z.string().min(1).optional(),
  events: z.array(z.enum(NOTIFY_EVENTS)).min(1).default(["new_order"]),
});
export type ConnectSheetsInput = z.infer<typeof connectSheetsSchema>;

export interface ConnectSheetsResult {
  spreadsheetId: string;
  routes: NotificationRouteView[];
}

export async function connectSheets(
  tenantId: string,
  raw: unknown,
): Promise<ConnectSheetsResult | { error: "invalid_spreadsheet" }> {
  const input = connectSheetsSchema.parse(raw);
  const spreadsheetId = extractSpreadsheetId(input.spreadsheet);
  if (!spreadsheetId) return { error: "invalid_spreadsheet" };
  const target = {
    spreadsheet_id: spreadsheetId,
    ...(input.sheetName ? { sheet_name: input.sheetName } : {}),
  };
  const routes: NotificationRouteView[] = [];
  for (const event of input.events) {
    routes.push(await upsertNotificationRoute(tenantId, { event, channel: "sheets", target }));
  }
  return { spreadsheetId, routes };
}

/** Remove every Google Sheets route for the tenant (disconnect). */
export async function disconnectSheets(tenantId: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const deleted = await tx
      .delete(notificationRoutes)
      .where(and(eq(notificationRoutes.tenantId, tenantId), eq(notificationRoutes.channel, "sheets")))
      .returning({ id: notificationRoutes.id });
    return deleted.length;
  });
}

// ---------------------------------------------------------------------------

function view(row: typeof notificationRoutes.$inferSelect): NotificationRouteView {
  return {
    id: row.id,
    event: row.event,
    channel: row.channel,
    target: asTarget(row.target),
    createdAt: toIso(row.createdAt),
  };
}
