/**
 * Ask-a-human help services (SPEC §11.1 group-inbox / §11.4).
 *
 * When the AI agent is missing an answer for a customer it posts a QUESTION into
 * the tenant's "AI Agent Helpcenter" forum topic and records a pending
 * telegram_help_requests row. A teammate REPLIES to that message; the reply is
 * correlated back via (group_chat_id, question_message_id) and the agent
 * rephrases the team's answer to the customer. If the team hasn't answered in
 * time, a delayed worker sends one "checking with my team" holding message.
 *
 * Iron rule 2: every DB unit opens its own withTenant(tenantId, …) — no bare db
 * calls, hand-written tenant_id predicates ride along RLS. The Telegram
 * transport is INJECTED (`TelegramBotClient`) so these are unit-testable with a
 * fake — this module never decrypts a token or touches the network directly.
 * The bot send is best-effort; the telegram_help_requests row is the source of
 * truth. These services are per-tenant (each opens its own withTenant); a
 * cross-tenant holding-message sweep is the worker's job (it iterates tenants
 * and calls dueHoldingRequests / markHoldingSent per tenant).
 */
import { telegramHelpRequests, withTenant } from "@chaty/db";
import { drizzleOperators } from "../../products/operators";
import type { TelegramBotClient } from "./client";
import { ensureHelpcenterTopic } from "./inbox";

/** What the agent wants to ask the team about a stuck conversation. */
export interface PostHelpQuestionOptions {
  /** the customer's message that stumped the agent (shown for context). */
  customerQuestion: string;
  /** the specific question the agent is asking the team to answer. */
  askText: string;
}

/** The posted question's ids — enough to correlate the team's reply later. */
export interface PostedHelpQuestion {
  requestId: string;
  groupChatId: string;
  topicId: number;
  /** message_id of the agent's question in the Helpcenter topic (reply target). */
  messageId: number;
}

/** A pending help request whose reply, once given, resolves back to a conversation. */
export interface ResolvedHelpReply {
  requestId: string;
  conversationId: string;
  /** the question the agent originally asked (to rephrase the answer against). */
  question: string;
}

/** A still-pending request whose holding message is now due to be sent. */
export interface DueHoldingRequest {
  requestId: string;
  conversationId: string;
}

/** Render the human-readable block posted into the Helpcenter topic. */
function renderHelpQuestion(opts: PostHelpQuestionOptions): string {
  return [
    "💬 A customer asked:",
    opts.customerQuestion,
    "",
    `❓ ${opts.askText}`,
    "",
    "↩️ Reply to this message to answer — I'll relay it to the customer.",
  ].join("\n");
}

/**
 * Post the agent's question into the tenant's "AI Agent Helpcenter" topic and
 * record a pending request. Returns null when the tenant has no pool group
 * (nowhere to ask) or the send didn't return a message_id (no reply target to
 * correlate against). Best-effort send; the DB row is the source of truth.
 */
export async function postHelpQuestion(
  tenantId: string,
  conversationId: string,
  opts: PostHelpQuestionOptions,
  botClient: TelegramBotClient,
): Promise<PostedHelpQuestion | null> {
  const ref = await ensureHelpcenterTopic(tenantId, botClient);
  if (!ref) return null; // no pool group → can't ask the team.

  const sent = await botClient.sendMessage(ref.groupChatId, renderHelpQuestion(opts), {
    messageThreadId: ref.topicId,
  });
  if (!sent.ok || typeof sent.messageId !== "number") return null;
  const messageId = sent.messageId;

  const requestId = await withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramHelpRequests)
      .values({
        tenantId,
        conversationId,
        question: opts.askText,
        groupChatId: ref.groupChatId,
        topicId: ref.topicId,
        questionMessageId: messageId,
        status: "pending",
      })
      .returning({ id: telegramHelpRequests.id });
    return row!.id;
  });

  return { requestId, groupChatId: ref.groupChatId, topicId: ref.topicId, messageId };
}

/**
 * Correlate a team member's reply back to its pending request: given the group
 * chat id + the message_id they replied to, atomically flip the PENDING request
 * to 'answered' (guarding status='pending' in the WHERE so a double reply is a
 * no-op) and return the conversation to relay the answer into. Null when no
 * pending request matches — including the second, already-answered reply.
 */
export async function resolveHelpReply(
  tenantId: string,
  groupChatId: string,
  questionMessageId: number,
  answer: string,
): Promise<ResolvedHelpReply | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const [row] = await tx
      .update(telegramHelpRequests)
      .set({ status: "answered", answer, answeredAt: new Date() })
      .where(
        and(
          eq(telegramHelpRequests.tenantId, tenantId),
          eq(telegramHelpRequests.groupChatId, groupChatId),
          eq(telegramHelpRequests.questionMessageId, questionMessageId),
          eq(telegramHelpRequests.status, "pending"),
        ),
      )
      .returning({
        requestId: telegramHelpRequests.id,
        conversationId: telegramHelpRequests.conversationId,
        question: telegramHelpRequests.question,
      });
    return row ?? null;
  });
}

/**
 * True when a still-pending help request exists for this conversation — so the
 * caller won't ask the team twice for one conversation.
 */
export async function pendingHelpRequestFor(
  tenantId: string,
  conversationId: string,
): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ id: telegramHelpRequests.id })
      .from(telegramHelpRequests)
      .where(
        and(
          eq(telegramHelpRequests.tenantId, tenantId),
          eq(telegramHelpRequests.conversationId, conversationId),
          eq(telegramHelpRequests.status, "pending"),
        ),
      )
      .limit(1);
    return rows.length > 0;
  });
}

/**
 * Still-'pending' requests created before `olderThan` that haven't had a holding
 * message sent yet (holding_sent_at IS NULL) — the candidates for the delayed
 * "checking with my team" nudge. Tenant-scoped; the worker sweeps tenants.
 */
export async function dueHoldingRequests(
  tenantId: string,
  olderThan: Date,
): Promise<DueHoldingRequest[]> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq, isNull, lt } = drizzleOperators();
    return tx
      .select({
        requestId: telegramHelpRequests.id,
        conversationId: telegramHelpRequests.conversationId,
      })
      .from(telegramHelpRequests)
      .where(
        and(
          eq(telegramHelpRequests.tenantId, tenantId),
          eq(telegramHelpRequests.status, "pending"),
          isNull(telegramHelpRequests.holdingSentAt),
          lt(telegramHelpRequests.createdAt, olderThan),
        ),
      );
  });
}

/** Stamp holding_sent_at now, so the holding message is only ever sent once. */
export async function markHoldingSent(tenantId: string, requestId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(telegramHelpRequests)
      .set({ holdingSentAt: new Date() })
      .where(
        and(eq(telegramHelpRequests.tenantId, tenantId), eq(telegramHelpRequests.id, requestId)),
      );
  });
}
