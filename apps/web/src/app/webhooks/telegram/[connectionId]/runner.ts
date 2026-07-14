/**
 * The channel agent-runner port (SPEC §11.1). The foundation dispatcher
 * (dispatchInbound) calls an INJECTED ChannelAgentRunner so @chaty/core never
 * imports @chaty/agent (agent depends on core; importing back would be circular).
 * This is the web wrapper that satisfies that port for the Telegram customer-bot
 * webhook: it calls the SAME runAgent as the widget (mode:'widget') with the SAME
 * enriched handoff/order notifiers, then maps AgentRun → ChannelAgentResult.
 *
 * "Everything runs on the v1 core unchanged" — a Telegram customer's message
 * reaches the identical guarded agent loop, and its handoff/order alerts fan out
 * through the tenant's notification_routes exactly like a widget conversation.
 */
import { runAgent as coreRunAgent, type AgentRun } from "@chaty/agent";
import type { ChannelAgentResult, ChannelAgentRunner, ChannelPendingOrder } from "@chaty/core";
// Relative (not "@/") imports: these are runtime VALUE imports, and vitest does
// not resolve the tsconfig "@/*" path alias for non-type imports (the platform
// webhook only aliases `import type`, which is erased). Mirrors handler.ts.
import { resolveOrderNotifier } from "../../../../lib/notify";
import { createHandoffNotifier, resolveNotifier } from "../../../../lib/chat/notify";

/**
 * Lift a still-to-confirm previewed order out of this turn's tool results (§11.3).
 * Faithful port of the widget handler's extractPendingOrder — the run's history
 * window strips tool results, so the confirmation_token must be carried forward
 * on the assistant message for the next turn's create_order.
 */
export function extractPendingOrder(run: AgentRun): ChannelPendingOrder | undefined {
  let found: ChannelPendingOrder | undefined;
  for (const tr of run.buffered.toolResults) {
    if (tr.toolName !== "preview_order") continue;
    const o = tr.output;
    if (!o || typeof o !== "object") continue;
    const rec = o as Record<string, unknown>;
    if (rec.ok !== true) continue;
    if (
      typeof rec.confirmation_token === "string" &&
      typeof rec.summary === "string" &&
      typeof rec.expires_at === "number"
    ) {
      // Keep the last successful preview of the turn.
      found = {
        token: rec.confirmation_token,
        summary: rec.summary,
        expiresAt: rec.expires_at,
      };
    }
  }
  return found;
}

/**
 * Build a ChannelAgentRunner bound to the real widget wiring. Notifiers are
 * resolved once per handler invocation (cheap) and shared across the turn's
 * inbound messages.
 */
export function makeChannelAgentRunner(
  env: Record<string, string | undefined> = process.env,
): ChannelAgentRunner {
  const notifier = createHandoffNotifier(resolveNotifier(), { env });
  const orderNotifier = resolveOrderNotifier();
  return async (input) => {
    const run = await coreRunAgent({
      tenant: input.tenant,
      conversation: input.conversation,
      history: input.history,
      message: input.message,
      mode: "widget",
      notifier,
      orderNotifier,
      // §11.3: forward a prior-turn preview so a bare "yes" reaches create_order
      // (create_order still re-validates the HMAC/binding/turn/single-use token).
      ...(input.pendingOrder ? { pendingOrder: input.pendingOrder } : {}),
    });
    const result: ChannelAgentResult = {
      text: run.buffered.text,
      handoff: run.handoff,
      usage: {
        inputTokens: run.usage.inputTokens,
        outputTokens: run.usage.outputTokens,
      },
      toolCalls: run.debug.toolCalls,
    };
    // §11.3: lift a fresh preview back out so the dispatcher persists it for the
    // following turn's confirmation.
    const nextPending = extractPendingOrder(run);
    if (nextPending) result.pendingOrder = nextPending;
    // §16 ask_team: surface the escalation so the dispatcher refunds the credit
    // (no reply this turn) and the webhook posts the question to the team. The
    // run's buffered text is already "" for this case, so no reply is sent.
    if (run.askTeam) result.askTeam = run.askTeam;
    return result;
  };
}
