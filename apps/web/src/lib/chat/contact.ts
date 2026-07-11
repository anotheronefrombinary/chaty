/**
 * Offline contact capture (SPEC §6 /v1/handoff/contact): when the AI is offline
 * (zero credits / agent paused) the widget collects an email or phone. This
 * writes to end_users + handoffs and flips the (owned) conversation to 'handoff'
 * so it surfaces in the admin inbox. The conversation is resolved+owned by the
 * caller (resolveConversation) before this runs — no IDOR here.
 */
import { conversations, endUsers, handoffs, messages, withTenant } from "@chaty/db";
import { bumpConversationLastMessage, drizzleOperators } from "@chaty/core";

export interface OfflineContactInput {
  conversationId: string;
  reason: string;
  email?: string | undefined;
  phone?: string | undefined;
  /** Optional message the visitor left alongside their contact. */
  message?: string | undefined;
}

/**
 * Persist the contact + a handoff row. Updates the (tenant, anonId) end_user with
 * whatever contact was supplied, records the visitor's message (if any), sets the
 * conversation to 'handoff', and inserts the handoff row. One transaction.
 */
export async function saveOfflineContact(
  tenantId: string,
  anonId: string,
  input: OfflineContactInput,
): Promise<void> {
  const { and, eq } = drizzleOperators();
  await withTenant(tenantId, async (tx) => {
    if (input.email !== undefined && input.email !== "") {
      await tx
        .update(endUsers)
        .set({ email: input.email })
        .where(and(eq(endUsers.tenantId, tenantId), eq(endUsers.anonId, anonId)));
    }

    if (input.message !== undefined && input.message !== "") {
      await tx.insert(messages).values({
        tenantId,
        conversationId: input.conversationId,
        role: "user",
        content: input.message,
      });
      await bumpConversationLastMessage(tx, tenantId, input.conversationId);
    }

    await tx
      .update(conversations)
      .set({ status: "handoff" })
      .where(and(eq(conversations.id, input.conversationId), eq(conversations.tenantId, tenantId)));

    await tx.insert(handoffs).values({
      tenantId,
      conversationId: input.conversationId,
      reason: input.reason,
      contactEmail: input.email ?? null,
      contactPhone: input.phone ?? null,
    });
  });
}
