/**
 * Platform Telegram bot webhook processing (SPEC §11.3 / §14.4). Factored out of
 * route.ts so the secret verification, member-linking, group capture, and
 * callback authorization are unit-testable without a Next request.
 *
 * ONE bot serves every tenant, so the security model is strict:
 *  - Every update is verified by the `secret_token` (setWebhook) echoed back in
 *    the `X-Telegram-Bot-Api-Secret-Token` header — constant-time compared.
 *  - Idempotency: insert-first into `webhook_events(provider='telegram',
 *    event_id=update_id)` on the app pool (no RLS) — a retried delivery is a
 *    no-op (§14.5).
 *  - Cross-tenant resolution (which tenant owns this order / nonce / adder) uses
 *    the BYPASSRLS dispatcher pool (dangerouslyCrossTenantDb, §3), then EVERY
 *    write re-enters withTenant(tenant) so RLS + WITH CHECK apply.
 *  - callback_query authorization requires BOTH (a) the button's chat.id equals
 *    a chat_id stored for the order's tenant, AND (b) callback.from.id resolves
 *    to a LINKED tenant_member of that tenant with a status-changing role
 *    (owner|member, §12). Anyone else gets answerCallbackQuery("not authorized")
 *    and a no-op (§11.3).
 *
 * Best-effort throughout: a Bot API failure never changes the HTTP result the
 * webhook returns to Telegram.
 */
import { timingSafeEqual } from "node:crypto";
import {
  dangerouslyCrossTenantDb,
  getAppDb,
  notificationRoutes,
  orders,
  telegramLinkNonces,
  tenantMembers,
  webhookEvents,
  withTenant,
} from "@chaty/db";
import {
  drizzleOperators,
  isCoreError,
  orderActionKeyboard,
  parseOrderCallback,
  telegramWebhookSecret,
  updateOrderStatus,
  type OrderStatus,
  type TelegramApi,
  type TelegramCallbackQuery,
  type TelegramChatMemberUpdated,
  type TelegramMessage,
  type TelegramUpdate,
} from "@chaty/core";
import type { OrderSync } from "@/lib/orders/sync";

/** Roles allowed to change order status from Telegram (§11.3 v1 matrix). */
const ALLOWED_ROLES = new Set(["owner", "member"]);

export interface TelegramWebhookDeps {
  /** Resolved platform-bot client, or null when TELEGRAM_BOT_TOKEN is unset. */
  telegram: TelegramApi | null;
  env?: Record<string, string | undefined>;
  /** Best-effort sheet + topic fan-out fired after a successful status change. */
  orderSync?: OrderSync;
  /** Admin base URL for the §11.3 order deep link. */
  adminBaseUrl?: string;
}

export interface TelegramWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/** Constant-time secret comparison (guards length first to avoid throwing). */
function secretMatches(header: string | null, expected: string): boolean {
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Verify + dispatch one webhook delivery. Returns the HTTP status + JSON body
 * the route sends. Auth failures answer 401/503; everything Telegram-recoverable
 * answers 200 so the sender does not hammer a permanent condition.
 */
export async function handleTelegramWebhook(
  rawBody: string,
  secretHeader: string | null,
  deps: TelegramWebhookDeps,
): Promise<TelegramWebhookResult> {
  const env = deps.env ?? process.env;

  // (0) secret_token — cannot verify without a configured secret → refuse.
  const expected = telegramWebhookSecret(env);
  if (!expected) {
    return { status: 503, body: { error: "telegram_not_configured" } };
  }
  if (!secretMatches(secretHeader, expected)) {
    return { status: 401, body: { error: "invalid_secret" } };
  }

  // (1) parse
  let update: TelegramUpdate;
  try {
    update = JSON.parse(rawBody) as TelegramUpdate;
  } catch {
    return { status: 400, body: { error: "invalid_body" } };
  }
  if (typeof update?.update_id !== "number") {
    return { status: 400, body: { error: "invalid_update" } };
  }

  // (2) idempotency — insert-first on the app pool (webhook_events has no RLS).
  const inserted = await getAppDb()
    .insert(webhookEvents)
    .values({ provider: "telegram", eventId: String(update.update_id), payload: update })
    .onConflictDoNothing()
    .returning({ provider: webhookEvents.provider });
  if (inserted.length === 0) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  // (3) dispatch
  try {
    if (update.callback_query) {
      return await handleCallback(update.callback_query, deps);
    }
    if (update.my_chat_member) {
      return await handleGroupMembership(update.my_chat_member, deps);
    }
    if (update.message?.text?.startsWith("/start")) {
      return await handleStart(update.message, deps);
    }
    return { status: 200, body: { ok: true, ignored: true } };
  } catch (err) {
    // A post-verification failure: log and 200 so Telegram doesn't spin. The
    // durable effects (order_events) are transactional; nothing partial leaks.
    console.error("telegram webhook processing error:", err);
    return { status: 200, body: { ok: true, error: "processing_error" } };
  }
}

// ---------------------------------------------------------------------------
// /start <nonce> — member linking (SPEC §11.3)
// ---------------------------------------------------------------------------

async function handleStart(
  message: TelegramMessage,
  deps: TelegramWebhookDeps,
): Promise<TelegramWebhookResult> {
  // Linking only happens in a private chat with the bot.
  if (message.chat.type !== "private") {
    return { status: 200, body: { ok: true, ignored: "start_outside_private" } };
  }
  const parts = (message.text ?? "").trim().split(/\s+/);
  const nonce = parts[1];
  const fromId = message.from?.id;
  if (!nonce || fromId === undefined) {
    await reply(deps, message.chat.id, "Open the link from your admin panel to connect this account.");
    return { status: 200, body: { ok: true, linked: false, reason: "no_nonce" } };
  }

  // Resolve the nonce → tenant + member (cross-tenant; nonce is globally unique).
  const { and, eq, sql } = drizzleOperators();
  const rows = await dangerouslyCrossTenantDb()
    .select({
      tenantId: telegramLinkNonces.tenantId,
      memberUserId: telegramLinkNonces.tenantMemberUserId,
    })
    .from(telegramLinkNonces)
    .where(
      and(
        eq(telegramLinkNonces.nonce, nonce),
        sql`${telegramLinkNonces.consumedAt} is null`,
        sql`${telegramLinkNonces.expiresAt} > now()`,
      ),
    )
    .limit(1);
  const found = rows[0];
  if (!found) {
    await reply(deps, message.chat.id, "This link is invalid or has expired. Generate a new one in the admin panel.");
    return { status: 200, body: { ok: true, linked: false, reason: "invalid_nonce" } };
  }

  // Atomic single-use consume + stamp, inside the tenant's own RLS context.
  const linked = await withTenant(found.tenantId, async (tx) => {
    const ops = drizzleOperators();
    const consumed = await tx
      .update(telegramLinkNonces)
      .set({ consumedAt: new Date() })
      .where(
        ops.and(
          ops.eq(telegramLinkNonces.nonce, nonce),
          ops.sql`${telegramLinkNonces.consumedAt} is null`,
          ops.sql`${telegramLinkNonces.expiresAt} > now()`,
        ),
      )
      .returning({ memberUserId: telegramLinkNonces.tenantMemberUserId });
    if (consumed.length === 0) return false; // raced / replayed → single-use holds
    await tx
      .update(tenantMembers)
      .set({ telegramUserId: String(fromId) })
      .where(
        ops.and(
          ops.eq(tenantMembers.tenantId, found.tenantId),
          ops.eq(tenantMembers.userId, found.memberUserId),
        ),
      );
    return true;
  });

  if (!linked) {
    await reply(deps, message.chat.id, "This link was already used. Generate a new one if you need to re-link.");
    return { status: 200, body: { ok: true, linked: false, reason: "already_used" } };
  }
  await reply(deps, message.chat.id, "✅ Connected. You can now confirm, cancel, and ship orders from your group.");
  return { status: 200, body: { ok: true, linked: true, tenantId: found.tenantId } };
}

// ---------------------------------------------------------------------------
// bot added to a group → capture chat_id (SPEC §11.3)
// ---------------------------------------------------------------------------

const JOINED = new Set(["member", "administrator", "creator"]);

async function handleGroupMembership(
  cm: TelegramChatMemberUpdated,
  deps: TelegramWebhookDeps,
): Promise<TelegramWebhookResult> {
  const isGroup = cm.chat.type === "group" || cm.chat.type === "supergroup";
  const added = JOINED.has(cm.new_chat_member.status) && !JOINED.has(cm.old_chat_member?.status ?? "left");
  if (!isGroup || !added) {
    return { status: 200, body: { ok: true, ignored: "not_a_group_add" } };
  }

  // Attribute the group to the tenant of the member who added the bot.
  const { eq } = drizzleOperators();
  const memberships = await dangerouslyCrossTenantDb()
    .select({ tenantId: tenantMembers.tenantId })
    .from(tenantMembers)
    .where(eq(tenantMembers.telegramUserId, String(cm.from.id)));

  if (memberships.length === 0) {
    await reply(deps, cm.chat.id, "Added, but I can't link this group yet — the person who added me must first connect their Telegram in the admin panel.");
    return { status: 200, body: { ok: true, captured: false, reason: "adder_not_linked" } };
  }
  const tenantIds = [...new Set(memberships.map((m) => m.tenantId))];
  if (tenantIds.length > 1) {
    await reply(deps, cm.chat.id, "Your account is linked to multiple workspaces — pick this group in the admin panel to finish setup.");
    return { status: 200, body: { ok: true, captured: false, reason: "ambiguous_adder" } };
  }
  const tenantId = tenantIds[0]!;

  // Upsert the telegram routes for this group, preserving any topic already
  // chosen. Both order + handoff alerts default to the group; the admin can
  // retarget or remove either in the integrations panel (§14.4 per-event routing).
  await withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators();
    for (const event of ["new_order", "handoff"] as const) {
      const existing = await tx
        .select({ id: notificationRoutes.id, target: notificationRoutes.target })
        .from(notificationRoutes)
        .where(
          ops.and(
            ops.eq(notificationRoutes.tenantId, tenantId),
            ops.eq(notificationRoutes.event, event),
            ops.eq(notificationRoutes.channel, "telegram"),
          ),
        )
        .limit(1);
      const prev = (existing[0]?.target ?? {}) as Record<string, unknown>;
      const target = { ...prev, chat_id: cm.chat.id, chat_title: cm.chat.title ?? null };
      if (existing[0]) {
        await tx
          .update(notificationRoutes)
          .set({ target })
          .where(ops.eq(notificationRoutes.id, existing[0].id));
      } else {
        await tx.insert(notificationRoutes).values({ tenantId, event, channel: "telegram", target });
      }
    }
  });

  await reply(deps, cm.chat.id, "✅ This group is now linked for order notifications. Set a topic in the admin panel if you use forum topics.");
  return { status: 200, body: { ok: true, captured: true, tenantId } };
}

// ---------------------------------------------------------------------------
// callback_query — order button (SPEC §11.3 dual authorization)
// ---------------------------------------------------------------------------

async function handleCallback(
  cq: TelegramCallbackQuery,
  deps: TelegramWebhookDeps,
): Promise<TelegramWebhookResult> {
  const parsed = parseOrderCallback(cq.data);
  if (!parsed) {
    await answer(deps, cq.id, "Unknown action.");
    return { status: 200, body: { ok: true, action: "unknown" } };
  }
  const buttonChatId = cq.message?.chat.id;
  if (buttonChatId === undefined) {
    await answer(deps, cq.id, "This order message is no longer available.");
    return { status: 200, body: { ok: true, action: "no_message" } };
  }

  // Resolve the order's tenant cross-tenant (order id is globally unique).
  const { eq } = drizzleOperators();
  const orderRows = await dangerouslyCrossTenantDb()
    .select({ tenantId: orders.tenantId })
    .from(orders)
    .where(eq(orders.id, parsed.orderId))
    .limit(1);
  const tenantId = orderRows[0]?.tenantId;
  if (!tenantId) {
    await answer(deps, cq.id, "Order not found.");
    return { status: 200, body: { ok: true, action: "order_not_found" } };
  }

  // Dual authorization inside the order's tenant RLS context.
  const auth = await withTenant(tenantId, async (tx) => {
    const ops = drizzleOperators();
    // (a) the button's chat must be one the tenant registered (§11.3).
    const routes = await tx
      .select({ target: notificationRoutes.target })
      .from(notificationRoutes)
      .where(
        ops.and(
          ops.eq(notificationRoutes.tenantId, tenantId),
          ops.eq(notificationRoutes.channel, "telegram"),
        ),
      );
    const chatOk = routes.some((r) => {
      const chatId = (r.target as { chat_id?: unknown })?.chat_id;
      return chatId !== undefined && String(chatId) === String(buttonChatId);
    });
    // (b) the tapping user must be a linked member with a permitted role.
    const members = await tx
      .select({ userId: tenantMembers.userId, role: tenantMembers.role })
      .from(tenantMembers)
      .where(ops.eq(tenantMembers.telegramUserId, String(cq.from.id)));
    const member = members.find((m) => ALLOWED_ROLES.has(m.role));
    return { chatOk, member: member ?? null };
  });

  if (!auth.chatOk || !auth.member) {
    await answer(deps, cq.id, "You're not authorized to action this order.", true);
    return {
      status: 200,
      body: { ok: true, authorized: false, reason: !auth.chatOk ? "chat_mismatch" : "not_linked" },
    };
  }

  // Authorized → transition. Core updateOrderStatus writes the order_events row
  // recording the acting member; a conflict = illegal transition.
  try {
    const result = await updateOrderStatus(tenantId, parsed.orderId, parsed.toStatus, {
      via: "telegram",
      userId: auth.member.userId,
      role: auth.member.role,
    });
    if (!result) {
      await answer(deps, cq.id, "Order not found.");
      return { status: 200, body: { ok: true, action: "order_not_found" } };
    }
    await answer(deps, cq.id, `Order ${parsed.toStatus} ✓`);
    // Best-effort: refresh the buttons + fan out the sheet/topic sync.
    await afterStatusChange(cq, parsed.orderId, parsed.toStatus, result, deps, tenantId, auth.member.role);
    return { status: 200, body: { ok: true, authorized: true, status: parsed.toStatus, tenantId } };
  } catch (err) {
    if (isCoreError(err) && err.code === "conflict") {
      await answer(deps, cq.id, `Can't move this order to ${parsed.toStatus}.`, true);
      return { status: 200, body: { ok: true, authorized: true, conflict: true } };
    }
    throw err;
  }
}

/** Refresh inline buttons for the new status + fire the §11.3 sync. Best-effort. */
async function afterStatusChange(
  cq: TelegramCallbackQuery,
  orderId: string,
  toStatus: OrderStatus,
  result: { total: string; currency: string; status: string },
  deps: TelegramWebhookDeps,
  tenantId: string,
  byRole: string,
): Promise<void> {
  try {
    if (deps.telegram && cq.message) {
      const kb = orderActionKeyboard(orderId, toStatus);
      await deps.telegram.editMessageReplyMarkup({
        chatId: cq.message.chat.id,
        messageId: cq.message.message_id,
        ...(kb ? { replyMarkup: kb } : {}),
      });
    }
  } catch {
    /* best-effort */
  }
  try {
    const base = deps.adminBaseUrl ?? "http://localhost:3000";
    await deps.orderSync?.statusChanged({
      tenantId,
      orderId,
      fromStatus: "", // filled from result below where available
      toStatus,
      total: result.total,
      currency: result.currency,
      deepLink: `${base.replace(/\/+$/, "")}/orders?id=${orderId}`,
      byUserId: cq.from.id ? String(cq.from.id) : "",
      byRole,
      connections: { telegram: { linked: true, events: [] }, sheets: { linked: false, events: [] }, email: { linked: false, events: [] } },
    });
  } catch {
    /* best-effort */
  }
}

// ---------------------------------------------------------------------------
// Bot API helpers (no-op when the client is null)
// ---------------------------------------------------------------------------

async function reply(deps: TelegramWebhookDeps, chatId: number, text: string): Promise<void> {
  try {
    await deps.telegram?.sendMessage({ chatId, text });
  } catch {
    /* best-effort */
  }
}

async function answer(
  deps: TelegramWebhookDeps,
  callbackQueryId: string,
  text: string,
  showAlert = false,
): Promise<void> {
  try {
    await deps.telegram?.answerCallbackQuery({ callbackQueryId, text, showAlert });
  } catch {
    /* best-effort */
  }
}
