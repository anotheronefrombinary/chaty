/**
 * Channel persistence — the per-channel end_user + conversation binding and
 * message writes the dispatcher uses. Mirrors apps/web/src/lib/chat/
 * conversation.ts (the widget's binding) but keyed by a stable per-channel
 * identity instead of the signed anon-token: a channel sender has no browser
 * token, so their end_user identity IS `${platform}:${externalUserId}` (unique
 * per (tenant, anon_id)). Every unit of work opens its own withTenant
 * transaction (iron rule 2); hand-written tenant_id predicates ride along RLS.
 */
import {
  conversations,
  creditLedger,
  endUsers,
  messages,
  withTenant,
  type TenantTx,
} from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { bumpConversationLastMessage } from "../conversations/last-message";
import type { ChannelPendingOrder, ChannelPlatform, HistoryMessage, NormalizedInbound } from "./types";

/** The stable per-channel end_user identity (unique on end_users(tenant_id, anon_id)). */
export function channelAnonId(platform: ChannelPlatform, externalUserId: string): string {
  return `${platform}:${externalUserId}`;
}

/** Upsert the (tenant, channel-identity) end_user; stamp a display name on first contact. */
async function ensureChannelEndUserTx(
  tx: TenantTx,
  tenantId: string,
  anonId: string,
  displayName: string | undefined,
): Promise<string> {
  const [inserted] = await tx
    .insert(endUsers)
    .values({ tenantId, anonId, ...(displayName ? { name: displayName } : {}) })
    .onConflictDoNothing({ target: [endUsers.tenantId, endUsers.anonId] })
    .returning({ id: endUsers.id });
  if (inserted) return inserted.id;
  const found = await tx.query.endUsers.findFirst({
    columns: { id: true },
    where: (e, { and, eq }) => and(eq(e.tenantId, tenantId), eq(e.anonId, anonId)),
  });
  if (!found) {
    throw new Error("ensureChannelEndUser: end_user vanished between insert and select");
  }
  return found.id;
}

export interface ChannelConversation {
  id: string;
  status: string;
}

/**
 * Find the sender's ongoing conversation on this channel (channel = platform,
 * status != 'closed'), else open a fresh one. A closed thread is never reopened
 * — the next inbound starts a new conversation (matching the widget's reopen
 * behavior). Returns the conversation id + its status (the dispatcher branches
 * on status != 'ai' for human takeover).
 */
export async function resolveChannelConversation(
  tenantId: string,
  platform: ChannelPlatform,
  inbound: NormalizedInbound,
): Promise<ChannelConversation> {
  return withTenant(tenantId, async (tx) => {
    const anonId = channelAnonId(platform, inbound.externalUserId);
    const endUserId = await ensureChannelEndUserTx(tx, tenantId, anonId, inbound.displayName);

    const existing = await tx.query.conversations.findFirst({
      columns: { id: true, status: true },
      where: (c, { and, eq, ne }) =>
        and(
          eq(c.tenantId, tenantId),
          eq(c.endUserId, endUserId),
          eq(c.channel, platform),
          ne(c.status, "closed"),
        ),
      orderBy: (c, { desc }) => [desc(c.createdAt)],
    });
    if (existing) return { id: existing.id, status: existing.status };

    const [created] = await tx
      .insert(conversations)
      .values({ tenantId, endUserId, channel: platform, status: "ai" })
      .returning({ id: conversations.id, status: conversations.status });
    if (!created) throw new Error("resolveChannelConversation: INSERT returned no row");
    return { id: created.id, status: created.status };
  });
}

/** Persist the customer's inbound message; returns its replay seq. */
export async function saveChannelUserMessage(
  tenantId: string,
  conversationId: string,
  content: string,
): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(messages)
      .values({ tenantId, conversationId, role: "user", content })
      .returning({ seq: messages.seq });
    await bumpConversationLastMessage(tx, tenantId, conversationId);
    return Number(row?.seq ?? 0);
  });
}

export interface ChannelAssistantMessageInput {
  replyId: string;
  text: string;
  toolCalls?: unknown;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /** A preview_order result from THIS turn awaiting confirmation next turn (§11.3). */
  pendingOrder?: ChannelPendingOrder;
}

/**
 * Persist the vetted assistant reply. The message id IS the reservation replyId
 * (= the -1 ai_reply ledger ref), tying the reply to its charge — identical to
 * the widget's saveAssistantMessage. When a pending order rides along it is
 * folded into the tool_calls jsonb (object shape `{ toolCalls, pendingOrder }`)
 * so getChannelPendingOrder can re-surface the confirmation_token next turn —
 * exactly the storage the widget's saveAssistantMessage uses (no schema change).
 */
export async function saveChannelAssistantMessage(
  tenantId: string,
  conversationId: string,
  input: ChannelAssistantMessageInput,
): Promise<void> {
  const toolCallsValue =
    input.pendingOrder !== undefined
      ? { toolCalls: input.toolCalls ?? [], pendingOrder: input.pendingOrder }
      : input.toolCalls;

  await withTenant(tenantId, async (tx) => {
    await tx.insert(messages).values({
      tenantId,
      conversationId,
      id: input.replyId,
      role: "assistant",
      content: input.text,
      ...(toolCallsValue !== undefined ? { toolCalls: toolCallsValue } : {}),
      ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
      ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
    });
    await bumpConversationLastMessage(tx, tenantId, conversationId);
  });
}

/**
 * The still-valid pending order (if any) from the most recent assistant message —
 * the §11.3 cross-turn bridge for channels. Returns undefined when the last
 * assistant turn did not preview an order, or when the preview has already
 * expired. A consumed preview is naturally not returned: once create_order runs,
 * the following assistant message carries no `pendingOrder`, so it stops being
 * surfaced. Faithful port of the widget's getPendingOrder.
 */
export async function getChannelPendingOrder(
  tenantId: string,
  conversationId: string,
): Promise<ChannelPendingOrder | undefined> {
  const row = await withTenant(tenantId, async (tx) =>
    tx.query.messages.findFirst({
      columns: { toolCalls: true },
      where: (m, { and, eq }) =>
        and(
          eq(m.tenantId, tenantId),
          eq(m.conversationId, conversationId),
          eq(m.role, "assistant"),
        ),
      orderBy: (m, { desc }) => [desc(m.seq)],
    }),
  );
  const raw = row?.toolCalls;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = (raw as { pendingOrder?: unknown }).pendingOrder;
  if (!p || typeof p !== "object") return undefined;
  const rec = p as Record<string, unknown>;
  if (
    typeof rec.token !== "string" ||
    typeof rec.summary !== "string" ||
    typeof rec.expiresAt !== "number"
  ) {
    return undefined;
  }
  if (rec.expiresAt <= Math.floor(Date.now() / 1000)) return undefined;
  return { token: rec.token, summary: rec.summary, expiresAt: rec.expiresAt };
}

/** Prior user/assistant turns, oldest→newest, capped — the agent's history window. */
export async function getChannelHistory(
  tenantId: string,
  conversationId: string,
  limit = 12,
): Promise<HistoryMessage[]> {
  const rows = await withTenant(tenantId, async (tx) =>
    tx.query.messages.findMany({
      columns: { role: true, content: true },
      where: (m, { and, eq, inArray }) =>
        and(
          eq(m.tenantId, tenantId),
          eq(m.conversationId, conversationId),
          inArray(m.role, ["user", "assistant"]),
        ),
      orderBy: (m, { desc }) => [desc(m.createdAt)],
      limit,
    }),
  );
  return rows
    .reverse()
    .filter((r): r is { role: string; content: string } => typeof r.content === "string" && r.content !== "")
    .map((r) => ({ role: r.role === "assistant" ? "assistant" : "user", content: r.content }));
}

// ---------------------------------------------------------------------------
// Credit reservation — mirrors apps/web/src/lib/chat/reservation.ts (§4/§5.3).
// A channel reply charges exactly like a widget reply: an ATOMIC decrement that
// gates on balance > 0, the -1 ai_reply ledger row in the same transaction, and
// a +1 compensating refund when the model call never lands.
// ---------------------------------------------------------------------------

export interface ChannelReserveResult {
  reserved: boolean;
  /** Balance AFTER a successful reservation; null when nothing was reserved. */
  balance: number | null;
}

export async function reserveChannelCredit(
  tenantId: string,
  replyId: string,
): Promise<ChannelReserveResult> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute(sql`
      update tenants set credit_balance = credit_balance - 1
      where id = ${tenantId} and credit_balance > 0
      returning credit_balance`);
    const rows = res.rows as Array<{ credit_balance: number | string }>;
    if (rows.length === 0) return { reserved: false, balance: null };
    await tx.insert(creditLedger).values({ tenantId, delta: -1, reason: "ai_reply", ref: replyId });
    return { reserved: true, balance: Number(rows[0]?.credit_balance ?? 0) };
  });
}

export async function refundChannelCredit(tenantId: string, replyId: string): Promise<void> {
  const { sql } = drizzleOperators();
  await withTenant(tenantId, async (tx) => {
    await tx.insert(creditLedger).values({ tenantId, delta: 1, reason: "refund", ref: replyId });
    await tx.execute(sql`update tenants set credit_balance = credit_balance + 1 where id = ${tenantId}`);
  });
}
