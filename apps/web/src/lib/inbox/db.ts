/**
 * Tenant-scoped reads and writes behind the §11.4 takeover transport. Every
 * function opens its own withTenant transaction (iron rule 2) with a
 * belt-and-suspenders tenant_id predicate (iron rule 4); RLS makes a foreign
 * conversation read as nonexistent, so cross-tenant access is impossible even
 * if a caller passes someone else's id.
 *
 * The write actions here are transport-only: takeover/handback are pure status
 * writes (the §4 chat handler already refuses the model when status != 'ai'),
 * and a human reply is a plain message insert that costs 0 credits — it never
 * touches the ledger (§11.4). The routes call notifyConversation() after these
 * commit so the customer's (and any watching admin's) stream wakes.
 */
import { conversations, messages, withTenant } from "@chaty/db";
import { bumpConversationLastMessage, drizzleOperators } from "@chaty/core";
import type { StreamMessage } from "./channel";

/** Cap on a single replay batch — bounds a cold full-history resume. */
const REPLAY_LIMIT = 1000;

function toIso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Replay every message with `seq > afterSeq`, oldest→newest (§11.4 resume). The
 * (conversation_id, seq) index makes this the exact planner path.
 */
export async function replayMessages(
  tenantId: string,
  conversationId: string,
  afterSeq: number,
  limit = REPLAY_LIMIT,
): Promise<StreamMessage[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.query.messages.findMany({
      columns: { seq: true, role: true, content: true, createdAt: true },
      where: (m, { and, eq, gt }) =>
        and(
          eq(m.tenantId, tenantId),
          eq(m.conversationId, conversationId),
          gt(m.seq, afterSeq),
        ),
      orderBy: (m, { asc }) => [asc(m.seq)],
      limit,
    }),
  );
  return rows.map((r) => ({
    seq: Number(r.seq ?? 0),
    role: r.role,
    content: r.content,
    createdAt: toIso(r.createdAt),
  }));
}

/** The highest message seq in a conversation, or 0 when it has none. */
export async function maxSeq(tenantId: string, conversationId: string): Promise<number> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute<{ max: number | string }>(sql`
      select coalesce(max(seq), 0)::bigint as max
      from messages
      where conversation_id = ${conversationId} and tenant_id = ${tenantId}
    `);
    return Number(res.rows[0]?.max ?? 0);
  });
}

/** Current status of a conversation, or null when it does not exist for this tenant. */
export async function conversationStatus(
  tenantId: string,
  conversationId: string,
): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const c = await tx.query.conversations.findFirst({
      columns: { status: true },
      where: (x, { and, eq }) => and(eq(x.id, conversationId), eq(x.tenantId, tenantId)),
    });
    return c?.status ?? null;
  });
}

export interface OwnershipResult {
  owned: boolean;
  status: string | null;
}

/**
 * Widget-side ownership check for the persistent stream: does this anon's
 * end_user own the conversation? Read-only (never creates a conversation, unlike
 * the chat path's resolveConversation) — a foreign or unknown id → {owned:false}.
 */
export async function conversationOwnedByAnon(
  tenantId: string,
  anonId: string,
  conversationId: string,
): Promise<OwnershipResult> {
  return withTenant(tenantId, async (tx) => {
    const eu = await tx.query.endUsers.findFirst({
      columns: { id: true },
      where: (e, { and, eq }) => and(eq(e.tenantId, tenantId), eq(e.anonId, anonId)),
    });
    if (!eu) return { owned: false, status: null };
    const c = await tx.query.conversations.findFirst({
      columns: { status: true, endUserId: true },
      where: (x, { and, eq }) => and(eq(x.id, conversationId), eq(x.tenantId, tenantId)),
    });
    if (!c || c.endUserId !== eu.id) return { owned: false, status: null };
    return { owned: true, status: c.status };
  });
}

// ---------------------------------------------------------------------------
// Write actions (admin, session-authed by the route)
// ---------------------------------------------------------------------------

export type TakeoverResult =
  | { ok: true; status: "human" }
  | { ok: false; reason: "not_found" | "closed" };

/** Pause the agent by writing status='human' + assigned_user_id (§11.4). */
export async function takeoverConversation(
  tenantId: string,
  conversationId: string,
  userId: string,
): Promise<TakeoverResult> {
  const { and, eq } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const existing = await tx.query.conversations.findFirst({
      columns: { status: true },
      where: (c) => and(eq(c.id, conversationId), eq(c.tenantId, tenantId)),
    });
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.status === "closed") return { ok: false, reason: "closed" };
    await tx
      .update(conversations)
      .set({ status: "human", assignedUserId: userId })
      .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
    return { ok: true, status: "human" };
  });
}

export type HandbackResult =
  | { ok: true; status: "ai" }
  | { ok: false; reason: "not_found" | "closed" };

/** Resume the agent: status='ai', clear the assignment (§11.4). */
export async function handbackConversation(
  tenantId: string,
  conversationId: string,
): Promise<HandbackResult> {
  const { and, eq } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const existing = await tx.query.conversations.findFirst({
      columns: { status: true },
      where: (c) => and(eq(c.id, conversationId), eq(c.tenantId, tenantId)),
    });
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.status === "closed") return { ok: false, reason: "closed" };
    await tx
      .update(conversations)
      .set({ status: "ai", assignedUserId: null })
      .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
    return { ok: true, status: "ai" };
  });
}

export type ReplyResult =
  | { ok: true; messageId: string; seq: number }
  | { ok: false; reason: "not_found" | "not_human" };

/**
 * Insert a human agent's reply as an assistant-role message (0 credits). Stored
 * as role='assistant' so the customer sees it as an incoming support message and
 * the §4 history window treats it coherently once handed back to the AI. Requires
 * the conversation to be in 'human' mode — you must take over before replying.
 */
export async function replyToConversation(
  tenantId: string,
  conversationId: string,
  text: string,
): Promise<ReplyResult> {
  const { and, eq } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const existing = await tx.query.conversations.findFirst({
      columns: { status: true },
      where: (c) => and(eq(c.id, conversationId), eq(c.tenantId, tenantId)),
    });
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.status !== "human") return { ok: false, reason: "not_human" };
    const [row] = await tx
      .insert(messages)
      .values({ tenantId, conversationId, role: "assistant", content: text })
      .returning({ id: messages.id, seq: messages.seq });
    if (!row) throw new Error("replyToConversation: INSERT returned no row");
    await bumpConversationLastMessage(tx, tenantId, conversationId);
    return { ok: true, messageId: row.id, seq: Number(row.seq) };
  });
}
