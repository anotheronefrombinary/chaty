/**
 * conversations.last_message_at maintenance (SPEC §11.4/§14.7).
 *
 * The denormalized last-activity cursor that lets the §15.2 inbox list and the
 * §11.4 idle-analysis sweep run index-driven (conversations_tenant_last_msg_idx
 * / conversations_idle_sweep_idx) instead of aggregating max(messages.created_at)
 * per conversation. It MUST be bumped in the SAME transaction as every
 * (non-playground) message insert so it never lags the true last message.
 *
 * greatest(last_message_at, now()) keeps the cursor MONOTONIC: concurrent
 * inserts serialize on the conversation row and each takes the max, so the
 * cursor can never move backwards regardless of commit order. now() is the
 * transaction timestamp — identical to the DEFAULT now() the message row's
 * created_at gets in the same transaction — so the cursor tracks
 * max(messages.created_at) exactly. NULL-safe: greatest() ignores a NULL cursor,
 * so a conversation's very first message stamps it cleanly.
 *
 * This is a CACHE for ordering/sweeping only (schema note): never trust it for
 * anything money- or isolation-related; the authoritative per-message order is
 * (conversation_id, messages.seq).
 */
import { conversations, type TenantTx } from "@chaty/db";
import { and, eq, sql } from "drizzle-orm";

/**
 * Bump conversations.last_message_at to now() (monotonic) for one conversation,
 * inside the caller's tenant transaction. Belt-and-suspenders tenant_id
 * predicate rides RLS (iron rule 4).
 */
export async function bumpConversationLastMessage(
  tx: TenantTx,
  tenantId: string,
  conversationId: string,
): Promise<void> {
  await tx
    .update(conversations)
    .set({ lastMessageAt: sql`greatest(${conversations.lastMessageAt}, now())` })
    .where(
      and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)),
    );
}
