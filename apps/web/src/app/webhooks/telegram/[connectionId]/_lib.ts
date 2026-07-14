/**
 * Per-connection Telegram CUSTOMER-bot webhook processing (SPEC §11.1). Factored
 * out of route.ts so the resolve → verify → dedupe → normalize → dispatch → send
 * pipeline is unit-testable without a Next request.
 *
 * Distinct from the ONE platform bot (../platform, §11.3 order notifications):
 * here each tenant runs its OWN bot, so the connection — and its secret — is
 * resolved from the URL's connectionId, not from env.
 *
 * Pipeline:
 *  (0) resolve the channel_connection by id on the BYPASSRLS dispatcher role and
 *      DECRYPT its credentials (resolveChannelConnection); an unknown id → 404, a
 *      disabled/undecryptable connection → a 200 no-op (failed-connection, never
 *      a crash — credential-gated like OpenAI).
 *  (1) VERIFY the per-connection secret_token header via the adapter (the secret
 *      lives in the decrypted credentials) — a mismatch → 401, before any write.
 *  (2) IDEMPOTENCY: insert-first into webhook_events keyed by
 *      `<connectionId>:<update_id>` (Telegram retries are at-least-once, and
 *      update_id is per-bot so it is namespaced by connection). A duplicate is a
 *      no-op — no double charge, no double reply.
 *  (3) NORMALIZE the Update (adapter.parseInbound) and run the foundation
 *      dispatcher (dispatchInbound → the SAME agent as the widget), then send the
 *      vetted reply back via the adapter (Bot API sendMessage).
 *
 * A transient model/DB failure after the credit reservation is rethrown by the
 * dispatcher (it already refunded); we RELEASE the idempotency claim and answer
 * 5xx so Telegram re-delivers and the reply can be regenerated. Everything else
 * answers 200 so Telegram does not hammer a permanent condition.
 */
import {
  captureGroup,
  channelAdapterRegistry,
  connectionBotToken,
  customerTopicLabel,
  defaultTelegramBotClientFactory,
  detectBotAddedToGroup,
  dispatchInbound,
  handleOperatorReply,
  isPrivateCustomerUpdate,
  mirrorInboundToTopic,
  pendingHelpRequestFor,
  postHelpQuestion,
  reserveChannelCredit,
  resolveChannelConnection,
  resolveConversationCustomer,
  resolveHelpReply,
  saveChannelAssistantMessage,
  drizzleOperators,
  registerTelegramChannelAdapter,
  TELEGRAM_SECRET_HEADER,
  type ChannelAdapter,
  type ChannelAgentRunner,
  type ChannelDispatchResult,
  type ChannelResolution,
  type DispatchInboundInput,
  type PostedHelpQuestion,
  type ResolvedHelpReply,
  type TelegramBotClient,
  type TelegramBotClientFactory,
} from "@chaty/core";
import { rephraseTeamAnswer } from "@chaty/agent";
import { getAppDb, webhookEvents } from "@chaty/db";
import { makeChannelAgentRunner } from "./runner";
// Relative value imports (vitest doesn't resolve "@/*" for runtime imports here).
import { captureServerException } from "../../../../lib/observability";
import { createLogger, errorFields, LOG_SOURCE } from "../../../../lib/log";

export interface CustomerTelegramWebhookDeps {
  /** The Telegram adapter (default: the registry's, ensured-registered). */
  adapter?: ChannelAdapter;
  /** Wrap @chaty/agent runAgent (default: the widget-equivalent runner). */
  runAgent?: ChannelAgentRunner;
  /** Resolve + decrypt the connection (default: resolveChannelConnection). */
  resolveConnection?: (connectionId: string) => Promise<ChannelResolution>;
  /** The foundation dispatcher (default: dispatchInbound). */
  dispatch?: (input: DispatchInboundInput) => Promise<ChannelDispatchResult>;
  /** Claim an event id for idempotency; true = new (process), false = duplicate. */
  dedupe?: (eventId: string, payload: unknown) => Promise<boolean>;
  /** Release a claimed event id so a retry re-processes after a transient error. */
  releaseDedupe?: (eventId: string) => Promise<void>;
  /** Build a per-connection Bot API client from the decrypted token (bridge B/C). */
  botClientFactory?: TelegramBotClientFactory;
  /** Reverse (group, topic) → conversation lookup for the operator-reply branch (bridge B). */
  resolveConversationByTopic?: (
    tenantId: string,
    groupChatId: string,
    topicId: number,
  ) => Promise<string | null>;
  /** Post the agent's ask_team question to the team Helpcenter (default: postHelpQuestion). */
  postHelpQuestion?: (
    tenantId: string,
    conversationId: string,
    opts: { customerQuestion: string; askText: string },
    botClient: TelegramBotClient,
  ) => Promise<PostedHelpQuestion | null>;
  /** True when a help request is already pending for a conversation (default: pendingHelpRequestFor). */
  pendingHelpRequestFor?: (tenantId: string, conversationId: string) => Promise<boolean>;
  /** Correlate a Helpcenter reply back to its pending help request (default: resolveHelpReply). */
  resolveHelpReply?: (
    tenantId: string,
    groupChatId: string,
    questionMessageId: number,
    answer: string,
  ) => Promise<ResolvedHelpReply | null>;
  /** Rephrase a team answer into an on-brand customer reply (default: rephraseTeamAnswer). */
  rephrase?: (input: {
    tenant: { id: string; name: string; litellmKey?: string | null; settings?: Record<string, unknown> | null };
    question: string;
    answer: string;
  }) => Promise<string>;
  env?: Record<string, string | undefined>;
}

export interface CustomerTelegramWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/** webhook_events provider tag for customer-bot deliveries (distinct from the platform bot's 'telegram'). */
const PROVIDER = "telegram_channel";

/** Insert-first idempotency on the app pool (webhook_events has no RLS). */
async function defaultDedupe(eventId: string, payload: unknown): Promise<boolean> {
  const inserted = await getAppDb()
    .insert(webhookEvents)
    .values({ provider: PROVIDER, eventId, payload: payload as object })
    .onConflictDoNothing()
    .returning({ provider: webhookEvents.provider });
  return inserted.length > 0;
}

async function defaultReleaseDedupe(eventId: string): Promise<void> {
  const { and, eq } = drizzleOperators();
  await getAppDb()
    .delete(webhookEvents)
    .where(and(eq(webhookEvents.provider, PROVIDER), eq(webhookEvents.eventId, eventId)));
}

/** Structured, secret-free ops line (shared web logger). */
const channelLog = createLogger(LOG_SOURCE.channelTelegram);
function log(event: string, fields: Record<string, unknown>): void {
  channelLog.warn(event, fields);
}

/**
 * Handle one customer-bot webhook delivery. Returns the HTTP status + JSON body
 * the route sends back to Telegram.
 */
export async function handleCustomerTelegramWebhook(
  connectionId: string,
  rawBody: string,
  secretHeader: string | null,
  deps: CustomerTelegramWebhookDeps = {},
): Promise<CustomerTelegramWebhookResult> {
  const env = deps.env ?? process.env;

  // The adapter must be registered (importing @chaty/core self-registers it; we
  // also call the explicit registrar defensively against bundler elision).
  const adapter = deps.adapter ?? channelAdapterRegistry.get("telegram") ?? registerTelegramChannelAdapter();
  if (!adapter) return { status: 503, body: { error: "telegram_adapter_unavailable" } };

  // (0) resolve + decrypt the connection (cross-tenant dispatcher read).
  const resolveConnection = deps.resolveConnection ?? ((id) => resolveChannelConnection(id, "telegram"));
  const resolution = await resolveConnection(connectionId);
  if (!resolution.ok) {
    switch (resolution.reason) {
      case "not_found":
      case "platform_mismatch":
        return { status: 404, body: { error: "connection_not_found" } };
      case "disabled":
        return { status: 200, body: { ok: true, ignored: "disabled" } };
      case "invalid_credentials":
        // Can't decrypt → can't verify the secret. A clean no-op (§14.6).
        return { status: 200, body: { ok: true, ignored: "invalid_credentials" } };
    }
  }
  const { tenant, connection } = resolution;

  // (1) verify the per-connection secret_token BEFORE any durable write.
  const verification = await adapter.verifyWebhook({
    method: "POST",
    headers: { [TELEGRAM_SECRET_HEADER]: secretHeader },
    rawBody,
    query: {},
    connection,
    env,
  });
  if (!verification.ok) return { status: 401, body: { error: "invalid_secret" } };

  // parse the Update.
  let update: unknown;
  try {
    update = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "invalid_body" } };
  }

  // (2) idempotency (namespaced by connection). Skip only when there is no id.
  const updateId = (update as { update_id?: unknown } | null)?.update_id;
  let eventId: string | undefined;
  if (typeof updateId === "number" || typeof updateId === "string") {
    eventId = `${connectionId}:${updateId}`;
    const dedupe = deps.dedupe ?? defaultDedupe;
    const isNew = await dedupe(eventId, update);
    if (!isNew) return { status: 200, body: { ok: true, duplicate: true } };
  }

  // (A) GROUP CAPTURE (§11.1 bridge): the bot was added to a group/supergroup →
  // capture it as a capacity-pool candidate for THIS connection's tenant. Best-
  // effort: a capture failure still answers 200 so Telegram doesn't re-hammer.
  const groupAdd = detectBotAddedToGroup(update);
  if (groupAdd) {
    await captureGroup(tenant.id, groupAdd.chatId, groupAdd.title).catch((err: unknown) => {
      log("group_capture_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
    });
    return { status: 200, body: { ok: true, captured: true } };
  }

  // A per-connection Bot API client from the DECRYPTED token (for the bridge's
  // topic sends). Null when the connection carries no token — B/C then no-op.
  const botToken = connectionBotToken(connection);
  const botClient = botToken ? (deps.botClientFactory ?? defaultTelegramBotClientFactory)(botToken) : null;

  // (B) OPERATOR REPLY (§11.1 bridge): a human replying inside a conversation's
  // forum topic → relay to the customer + pause the AI, or "/resume". When the
  // topic isn't bound to a conversation this returns handled:false and we fall
  // through to normal handling (an unrelated group message). Best-effort.
  try {
    const opDeps = deps.resolveConversationByTopic
      ? { resolveConversationByTopic: deps.resolveConversationByTopic }
      : {};
    const op = await handleOperatorReply(
      update,
      { tenantId: tenant.id, connection, adapter, botClient },
      opDeps,
    );
    if (op.handled) {
      return { status: 200, body: { ok: true, operator: op.action, conversationId: op.conversationId } };
    }
  } catch (err) {
    log("operator_reply_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
  }

  // (B2) HELPCENTER REPLY (§11.1 / §11.4): a teammate answered the AGENT's escalated
  // ask_team question by REPLYING to it in the "AI Agent Helpcenter" topic. Shape:
  // a supergroup message, threaded, a reply to a specific message, not from the bot
  // itself. Correlate it to the pending help request by the replied-to message id;
  // on a match, rephrase the answer on-brand and deliver it to the customer as the
  // bot. (An operator conversation-topic reply was already handled above — that
  // resolves a bound CONVERSATION topic; this resolves a pending HELP REQUEST.) On
  // no match it falls through to the non_private_chat drop below. Best-effort → 200.
  const replyMsg = (
    update as {
      message?: {
        chat?: { id?: number | string; type?: string };
        message_thread_id?: number;
        from?: { is_bot?: boolean };
        text?: string;
        reply_to_message?: { message_id?: number };
      };
    }
  ).message;
  if (
    botClient &&
    replyMsg?.chat?.type === "supergroup" &&
    replyMsg.chat.id !== undefined &&
    replyMsg.chat.id !== null &&
    typeof replyMsg.message_thread_id === "number" &&
    replyMsg.from?.is_bot !== true &&
    typeof replyMsg.reply_to_message?.message_id === "number" &&
    typeof replyMsg.text === "string" &&
    replyMsg.text.trim() !== ""
  ) {
    const teamAnswer = replyMsg.text;
    let resolved: ResolvedHelpReply | null = null;
    try {
      resolved = await (deps.resolveHelpReply ?? resolveHelpReply)(
        tenant.id,
        String(replyMsg.chat.id),
        replyMsg.reply_to_message.message_id,
        teamAnswer,
      );
    } catch (err) {
      log("help_reply_resolve_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
    }
    if (resolved) {
      const conversationId = resolved.conversationId;
      try {
        // (1) rephrase the team's answer into an on-brand customer reply — fact-
        // locked to that answer, in the customer's language. Fall back to the raw
        // team answer if the model call fails, so the customer is still helped.
        let replyText: string;
        try {
          replyText = await (deps.rephrase ?? rephraseTeamAnswer)({
            tenant: {
              id: tenant.id,
              name: tenant.name,
              litellmKey: tenant.litellmKey ?? null,
              settings: tenant.settings ?? null,
            },
            question: resolved.question,
            answer: teamAnswer,
          });
        } catch (err) {
          log("help_reply_rephrase_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
          replyText = teamAnswer.trim();
        }
        if (replyText.trim() === "") replyText = teamAnswer.trim();

        // (2) charge ONE credit for this customer reply (the ask_team turn refunded
        // its reservation, so an answered escalation nets exactly one reply's
        // credit). The persisted assistant message id IS the ledger ref, like a
        // normal reply; at zero balance reserve no-ops and we still deliver the
        // human's answer rather than drop it.
        const replyId = crypto.randomUUID();
        await reserveChannelCredit(tenant.id, replyId).catch(() => {});

        // Deliver to the customer as the bot, then persist + mirror. Each step is
        // individually guarded so one failure never blocks the others.
        const customer = await resolveConversationCustomer(tenant.id, conversationId).catch(() => null);
        if (customer) {
          const sent = await adapter
            .sendMessage(connection, customer.externalUserId, replyText)
            .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
          if (!sent.ok) {
            log("help_reply_send_failed", { connectionId, tenantId: tenant.id, error: sent.error ?? "unknown" });
          }
        }
        await saveChannelAssistantMessage(tenant.id, conversationId, { replyId, text: replyText }).catch(
          (err: unknown) => log("help_reply_persist_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) }),
        );
        // Echo the delivered reply into the conversation's own topic (behavior C),
        // so the team watching that thread sees the answer land. No-op without a
        // pool group; best-effort.
        await mirrorInboundToTopic(
          { tenantId: tenant.id, botClient },
          conversationId,
          { label: customerTopicLabel(customer?.name, conversationId), customerText: "", agentText: replyText },
        ).catch((err: unknown) =>
          log("help_reply_mirror_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) }),
        );
      } catch (err) {
        log("help_reply_relay_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
      }
      return { status: 200, body: { ok: true, help: "relayed", conversationId } };
    }
    // no pending help request matched → fall through to the existing handling.
  }

  // Only PRIVATE-chat messages are customer conversations. The bot is a
  // topic-admin of its pool supergroups, so it also receives group chatter (the
  // General / Orders topic, unbound topics, and replies not tied to a bound
  // conversation). A message in a non-private chat must NOT reach the agent —
  // that would open a bogus conversation keyed to an operator, burn a credit,
  // and DM that operator. (Updates with no `message` — edited_message, etc. —
  // fall through to parseInbound's no_message path, unchanged.)
  const rawMsg = (
    update as { message?: { chat?: { id?: number; type?: string; title?: string } } }
  ).message;
  if (rawMsg && rawMsg.chat?.type !== "private") {
    // LEARN the group. A bot can't enumerate its groups (no Bot API for it), and
    // my_chat_member only fires on add (and only if the webhook subscribes to it —
    // older connections don't). So capture the group from ANY message the bot (a
    // group admin) receives here: it then shows under "Detect groups". Best-effort.
    if (
      typeof rawMsg.chat?.id === "number" &&
      (rawMsg.chat.type === "supergroup" || rawMsg.chat.type === "group")
    ) {
      await captureGroup(tenant.id, String(rawMsg.chat.id), rawMsg.chat.title ?? null).catch(
        (err: unknown) => log("group_capture_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) }),
      );
    }
    return { status: 200, body: { ok: true, ignored: "non_private_chat" } };
  }

  // (3) normalize → dispatch → send.
  const inbounds = adapter.parseInbound(update);
  if (inbounds.length === 0) return { status: 200, body: { ok: true, ignored: "no_message" } };

  const dispatch = deps.dispatch ?? dispatchInbound;
  const runAgent = deps.runAgent ?? makeChannelAgentRunner(env);

  const results: Array<Record<string, unknown>> = [];
  for (const inbound of inbounds) {
    let result: ChannelDispatchResult;
    try {
      result = await dispatch({ tenant, connection, inbound, runAgent });
    } catch (err) {
      // The dispatcher rethrows ONLY a transient model/DB failure, AND only after
      // it refunded the reservation — so nothing is charged. Release the
      // idempotency claim and answer 5xx so Telegram re-delivers and the reply
      // can be regenerated (the dispatcher's documented retry contract).
      if (eventId) await (deps.releaseDedupe ?? defaultReleaseDedupe)(eventId).catch(() => {});
      channelLog.error("processing_error", { connectionId, tenantId: tenant.id, ...errorFields(err) });
      // A genuine transient failure surfaced as a 5xx — route it to Sentry (§14.5).
      captureServerException(err, {
        tenantId: tenant.id,
        tags: { source: "telegram_webhook", connection_id: connectionId },
      });
      return { status: 500, body: { error: "processing_error" } };
    }

    if (result.status === "replied") {
      // Send is BEST-EFFORT and never triggers a retry: the dispatcher already
      // persisted the vetted reply and the charge stands, so a redelivery would
      // double-charge. A send failure is logged; the reply is still in the inbox.
      const sent = await adapter
        .sendMessage(connection, inbound.externalUserId, result.text)
        .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
      if (!sent.ok) {
        log("send_failed", { connectionId, tenantId: tenant.id, error: sent.error ?? "unknown" });
      }
      results.push({ status: result.status, sent: sent.ok });
    } else if (result.status === "ask_team") {
      // (A) ASK → post the agent's question to the team Helpcenter. Send the
      // customer NOTHING this turn — the dispatcher already refunded the credit.
      // No-op when there's no bot token, no question, no pool group (postHelpQuestion
      // → null), or a help request is already pending for this conversation. All
      // best-effort: a failure here never blocks the webhook's 200.
      if (botClient && result.askTeam) {
        try {
          const pending = await (deps.pendingHelpRequestFor ?? pendingHelpRequestFor)(
            tenant.id,
            result.conversationId,
          );
          if (!pending) {
            await (deps.postHelpQuestion ?? postHelpQuestion)(
              tenant.id,
              result.conversationId,
              { customerQuestion: inbound.text, askText: result.askTeam.question },
              botClient,
            );
          }
        } catch (err) {
          log("help_question_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
        }
      }
      results.push({ status: result.status });
    } else {
      results.push({ status: result.status, reason: result.reason });
    }

    // (C) MIRROR (§11.1 bridge): echo a private-chat turn into the conversation's
    // forum topic so the team watches it live. Best-effort + gated on an eligible
    // pool group (mirrorInboundToTopic → false when none), so a tenant WITHOUT
    // pool groups behaves EXACTLY as before. Never affects the customer reply.
    if (botClient && isPrivateCustomerUpdate(update)) {
      try {
        await mirrorInboundToTopic(
          { tenantId: tenant.id, botClient },
          result.conversationId,
          {
            label: customerTopicLabel(inbound.displayName, result.conversationId),
            customerText: inbound.text,
            ...(result.status === "replied" ? { agentText: result.text } : {}),
          },
        );
      } catch (err) {
        log("topic_mirror_failed", { connectionId, tenantId: tenant.id, ...errorFields(err) });
      }
    }
  }
  return { status: 200, body: { ok: true, results } };
}
