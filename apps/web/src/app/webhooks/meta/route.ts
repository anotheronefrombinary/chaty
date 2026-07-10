/**
 * GET/POST /webhooks/meta  (SPEC §11.1 — Messenger + Instagram DM, one Meta app)
 *
 * The ONE shared callback URL configured in the Meta app dashboard. Meta posts
 * every page/IG-account event here; the handler verifies the app-level
 * signature (POST) or the subscription handshake (GET), routes each entry to a
 * tenant by the page/IG id, and runs it through the SAME agent as the widget.
 *
 * This file owns the real wiring (notifiers, runAgent, the webhook_events
 * dedupe) — the testable orchestration lives in ./_lib. nodejs runtime: raw
 * body (X-Hub-Signature-256 is computed over the exact bytes), node crypto, pg
 * for the cross-tenant connection read + withTenant writes in dispatchInbound.
 *
 * DORMANT: no-ops cleanly until Meta App Review + per-tenant OAuth connections
 * land, and until the core adapters are re-exported so they register (see
 * packages/core/src/channels/messenger/index.ts).
 */
import { runAgent } from "@chaty/agent";
import {
  channelAdapterRegistry,
  dispatchInbound,
  type ChannelAgentResult,
  type ChannelAgentRunner,
} from "@chaty/core";
import { getAppDb, webhookEvents } from "@chaty/db";
import { createHandoffNotifier, resolveNotifier } from "@/lib/chat";
import { resolveOrderNotifier } from "@/lib/notify";
import {
  handleMetaWebhook,
  metaAppSecret,
  metaVerifyToken,
  renderMetaResponse,
  resolveMetaConnection,
  type MetaPlatform,
  type MetaWebhookDeps,
} from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The channel agent runner: wraps @chaty/agent's runAgent (mode 'widget' — the
 * SAME agent as the widget, §11.1) with the platform notifiers, mapping its
 * AgentRun → ChannelAgentResult.
 */
function createMetaRunAgent(): ChannelAgentRunner {
  const handoffNotifier = createHandoffNotifier(resolveNotifier());
  const orderNotifier = resolveOrderNotifier();
  return async (input) => {
    const run = await runAgent({
      tenant: input.tenant,
      conversation: input.conversation,
      history: input.history,
      message: input.message,
      mode: "widget",
      notifier: handoffNotifier,
      orderNotifier,
    });
    const result: ChannelAgentResult = {
      text: run.buffered.text,
      handoff: run.handoff,
      usage: { inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens },
    };
    if (run.debug.toolCalls) result.toolCalls = run.debug.toolCalls;
    return result;
  };
}

/** webhook_events insert-first dedupe (app pool, no RLS) — true if the mid was already processed. */
async function metaDedupe(eventId: string): Promise<boolean> {
  const inserted = await getAppDb()
    .insert(webhookEvents)
    .values({ provider: "meta", eventId, payload: { mid: eventId } })
    .onConflictDoNothing()
    .returning({ provider: webhookEvents.provider });
  return inserted.length === 0;
}

function metaWebhookDeps(): MetaWebhookDeps {
  const env = process.env;
  return {
    appSecret: metaAppSecret(env),
    verifyToken: metaVerifyToken(env),
    getAdapter: (platform: MetaPlatform) => channelAdapterRegistry.get(platform),
    resolveConnection: resolveMetaConnection,
    runAgent: createMetaRunAgent(),
    dispatch: dispatchInbound,
    dedupe: metaDedupe,
    env,
  };
}

export async function GET(request: Request): Promise<Response> {
  const query = Object.fromEntries(new URL(request.url).searchParams.entries());
  const res = await handleMetaWebhook({ method: "GET", query, rawBody: "", headers: {} }, metaWebhookDeps());
  return renderMetaResponse(res);
}

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const headers: Record<string, string | null> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const res = await handleMetaWebhook({ method: "POST", query: {}, rawBody, headers }, metaWebhookDeps());
  return renderMetaResponse(res);
}
