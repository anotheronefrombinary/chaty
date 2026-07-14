/**
 * dispatchInbound — SPEC §11.1: given a RESOLVED (tenant, channel_connection,
 * normalized inbound), route the message through the SAME agent as the widget
 * and return the assistant text for the adapter to send back.
 *
 * It reproduces the widget handler's discipline (apps/web/src/lib/chat/
 * handler.ts) for a channel context:
 *   (a) find/create the per-channel end_user + conversation (channel = platform);
 *   (b) human takeover: status != 'ai' → persist + queue, no agent, no charge (§11.4);
 *   (c) §17.3 tenant kill switch: agent_paused → persist + skip, no charge;
 *   (d) ATOMIC credit reservation BEFORE the model call — zero balance → persist
 *       + skip (the owner is notified out-of-band by the caller); charges 1
 *       credit like any reply, refunded if the model call never lands;
 *   (e) call the injected runAgent (mode 'widget'-equivalent), persist the vetted
 *       reply, and return it.
 *
 * The agent runner is INJECTED (ChannelAgentRunner) so core never imports
 * @chaty/agent (agent depends on core — importing back would be circular). The
 * web webhook route wraps runAgent (mode:'widget', notifier/orderNotifier) to
 * satisfy the port. The inbound message is persisted exactly once in every
 * NON-error branch; a post-reservation failure refunds the credit and rethrows
 * so the platform re-delivers the webhook (retried, never silently dropped nor
 * left double-charged).
 */
import { getChannelHistory, getChannelPendingOrder, refundChannelCredit, reserveChannelCredit, resolveChannelConversation, saveChannelAssistantMessage, saveChannelUserMessage } from "./store";
import type {
  ChannelAgentRunner,
  ChannelConnection,
  ChannelDispatchResult,
  ChannelTenant,
  NormalizedInbound,
} from "./types";

export interface DispatchInboundInput {
  /** The resolved tenant that owns the connection (with agent_paused + settings). */
  tenant: ChannelTenant;
  /** The resolved + decrypted channel connection. */
  connection: ChannelConnection;
  /** The adapter's normalized inbound message. */
  inbound: NormalizedInbound;
  /** The agent core (wrap @chaty/agent's runAgent with mode:'widget' + notifiers). */
  runAgent: ChannelAgentRunner;
  /** History window size handed to the agent (default 12, like the widget). */
  historyLimit?: number;
  /** Test seam for id minting (the reply/ledger ref). */
  newReplyId?: () => string;
}

/**
 * Route one inbound channel message. Never throws for an ordinary flow outcome
 * (paused/queued/no-credits) — it returns a typed result. A genuine model/DB
 * failure after reservation refunds the credit and rethrows so the caller can
 * surface a transient error to the platform (Telegram/Meta retry the webhook).
 */
export async function dispatchInbound(
  input: DispatchInboundInput,
): Promise<ChannelDispatchResult> {
  const { tenant, connection, inbound } = input;
  const platform = connection.platform;
  const newReplyId = input.newReplyId ?? (() => crypto.randomUUID());
  const historyLimit = input.historyLimit ?? 12;

  // (a) bind the per-channel end_user + conversation.
  const convo = await resolveChannelConversation(tenant.id, platform, inbound);

  // (b) human takeover: a person owns the thread → persist + queue, no agent.
  if (convo.status !== "ai") {
    await saveChannelUserMessage(tenant.id, convo.id, inbound.text);
    return { status: "queued", conversationId: convo.id, reason: "human_takeover" };
  }

  // (c) §17.3 per-tenant kill switch: persist so the owner still sees the DM,
  // but do not invoke the agent or charge.
  if (tenant.agentPaused) {
    await saveChannelUserMessage(tenant.id, convo.id, inbound.text);
    return { status: "skipped", conversationId: convo.id, reason: "agent_paused" };
  }

  // (d) ATOMIC reservation BEFORE the model call (§4/§5.3). Zero balance →
  // persist the inbound (so it is not lost) and skip; caller notifies the owner.
  const replyId = newReplyId();
  const reservation = await reserveChannelCredit(tenant.id, replyId);
  if (!reservation.reserved) {
    await saveChannelUserMessage(tenant.id, convo.id, inbound.text);
    return { status: "skipped", conversationId: convo.id, reason: "no_credits" };
  }

  let run;
  try {
    // History + pending-order reads and the inbound persist all live INSIDE the
    // try compensated by refundChannelCredit: reserveChannelCredit already
    // committed the -1 charge, so ANY failure here (a DB read/write hiccup)
    // would otherwise leak the reserved credit permanently. Mirrors the widget
    // handler, whose getRecentHistory/getPendingOrder/saveUserMessage sit inside
    // the same refund-compensated try.
    //
    // Read history BEFORE persisting the current message (so it is not
    // duplicated as both history and `message`), then persist the inbound.
    const history = await getChannelHistory(tenant.id, convo.id, historyLimit);
    // §11.3: re-surface a previewed order awaiting confirmation from the prior turn
    // (the history window strips the tool result that held the token) so a bare
    // "yes" on THIS turn can reach create_order — mirrors the widget handler.
    const pendingOrder = await getChannelPendingOrder(tenant.id, convo.id);
    await saveChannelUserMessage(tenant.id, convo.id, inbound.text);
    run = await input.runAgent({
      tenant: {
        id: tenant.id,
        name: tenant.name,
        litellmKey: tenant.litellmKey ?? null,
        settings: tenant.settings ?? null,
      },
      conversation: { id: convo.id },
      history,
      message: inbound.text,
      ...(pendingOrder ? { pendingOrder } : {}),
    });
  } catch (err) {
    // Nothing landed → compensate the reservation (§4/§5.3), then rethrow so the
    // route can answer a transient error (the platform re-delivers the webhook).
    await refundChannelCredit(tenant.id, replyId).catch(() => {});
    throw err;
  }

  // §16 ask_team: the agent escalated a genuine knowledge gap to a human instead
  // of answering — its buffered text is empty and the turn produced NO customer
  // reply (the SAME way the guard-failure path suppresses a draft). A credit buys
  // a reply (§4/§5.3), so refund the reservation and return WITHOUT persisting an
  // (empty) assistant message; the webhook posts the question to the team and
  // decides the customer holding message. The empty-text guard is belt-and-
  // suspenders: an empty draft is never charged nor sent even without askTeam.
  if (run.askTeam || run.text.trim() === "") {
    await refundChannelCredit(tenant.id, replyId).catch(() => {});
    return {
      status: "ask_team",
      conversationId: convo.id,
      ...(run.askTeam ? { askTeam: run.askTeam } : {}),
    };
  }

  // Reply landed and was vetted (§16.4) → persist BEFORE the adapter sends, so
  // the charge stands even if the outbound send fails. Best-effort persist.
  await saveChannelAssistantMessage(tenant.id, convo.id, {
    replyId,
    text: run.text,
    toolCalls: run.toolCalls,
    inputTokens: run.usage.inputTokens,
    outputTokens: run.usage.outputTokens,
    // §11.3: persist a fresh preview so the NEXT turn's dispatch can re-surface it.
    ...(run.pendingOrder ? { pendingOrder: run.pendingOrder } : {}),
  }).catch(() => {});

  return {
    status: "replied",
    conversationId: convo.id,
    text: run.text,
    handoff: run.handoff,
    usage: run.usage,
  };
}
