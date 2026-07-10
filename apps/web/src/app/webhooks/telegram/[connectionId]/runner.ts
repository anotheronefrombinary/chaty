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
import { runAgent as coreRunAgent } from "@chaty/agent";
import type { ChannelAgentRunner } from "@chaty/core";
// Relative (not "@/") imports: these are runtime VALUE imports, and vitest does
// not resolve the tsconfig "@/*" path alias for non-type imports (the platform
// webhook only aliases `import type`, which is erased). Mirrors handler.ts.
import { resolveOrderNotifier } from "../../../../lib/notify";
import { createHandoffNotifier, resolveNotifier } from "../../../../lib/chat/notify";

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
    });
    return {
      text: run.buffered.text,
      handoff: run.handoff,
      usage: {
        inputTokens: run.usage.inputTokens,
        outputTokens: run.usage.outputTokens,
      },
      toolCalls: run.debug.toolCalls,
    };
  };
}
