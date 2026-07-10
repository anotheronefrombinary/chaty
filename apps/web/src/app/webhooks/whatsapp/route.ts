/**
 * WhatsApp Business Cloud API webhook (SPEC §11.1, Meta).
 *
 *   GET  /webhooks/whatsapp  → Meta hub.challenge verification handshake
 *   POST /webhooks/whatsapp  → message deliveries (one Meta app fans every
 *                              tenant's number into this single callback URL)
 *
 * The route is THIN: it reads the raw body/headers/query and delegates to the
 * unit-tested `_lib`, providing the live deps — the registered adapter, the
 * cross-tenant connection resolver, the runAgent wrapper (SAME agent as the
 * widget), and webhook_events-backed idempotency. nodejs runtime: the raw body is
 * required for the X-Hub-Signature-256 HMAC and for node crypto inside the adapter.
 *
 * ⚠️ DORMANT until the founder clears Meta App Review + Business Verification AND
 * the 2026-01-15 WhatsApp AI-chatbot policy (docs/ops/meta-review.md). While
 * dormant the adapter is not registered (WHATSAPP_CHANNEL_ENABLED unset), so both
 * verbs answer a clean "not available" — no live call, no crash.
 */
import { NextResponse } from "next/server";
import { runAgent } from "@chaty/agent";
import {
  channelAdapterRegistry,
  channelPlatformSchema,
  decryptCredential,
  drizzleOperators,
  type ChannelAgentRunner,
  type ChannelConnection,
  type ChannelResolution,
  type ChannelTenant,
} from "@chaty/core";
import {
  channelConnections,
  dangerouslyCrossTenantDb,
  getAppDb,
  tenants,
  webhookEvents,
} from "@chaty/db";
import { createHandoffNotifier, resolveNotifier } from "@/lib/chat";
import { resolveOrderNotifier } from "@/lib/notify";
import {
  handleWhatsAppVerification,
  handleWhatsAppWebhook,
  type WhatsAppWebhookDeps,
} from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET verification — Meta expects the raw hub.challenge echoed back as text. */
export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const query = Object.fromEntries(url.searchParams.entries());
  const result = await handleWhatsAppVerification(query, {
    adapter: channelAdapterRegistry.get("whatsapp") ?? null,
    env: process.env,
  });
  return new Response(result.body, {
    status: result.status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** POST delivery — verify signature, route by phone_number_id, dispatch, reply. */
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const headers: Record<string, string | null | undefined> = {
    "x-hub-signature-256": request.headers.get("x-hub-signature-256"),
  };
  const result = await handleWhatsAppWebhook(rawBody, headers, liveDeps());
  return NextResponse.json(result.body, { status: result.status });
}

// ---------------------------------------------------------------------------
// live dependency wiring
// ---------------------------------------------------------------------------

function liveDeps(): WhatsAppWebhookDeps {
  return {
    // null until armed (WHATSAPP_CHANNEL_ENABLED) + wired onto the registry.
    adapter: channelAdapterRegistry.get("whatsapp") ?? null,
    resolveConnection: resolveWhatsAppConnection,
    runAgent: channelRunAgent(),
    markInbound: markWhatsAppInbound,
    env: process.env,
  };
}

/**
 * Wrap @chaty/agent's runAgent as the channel ChannelAgentRunner — mode:'widget'
 * with the §14.4 handoff notifier + §11.3 order notifier, mapping AgentRun →
 * ChannelAgentResult. Identical agent path to the widget chat handler.
 */
function channelRunAgent(): ChannelAgentRunner {
  return async (input) => {
    const run = await runAgent({
      tenant: {
        id: input.tenant.id,
        name: input.tenant.name,
        litellmKey: input.tenant.litellmKey ?? null,
        settings: input.tenant.settings ?? null,
      },
      conversation: { id: input.conversation.id },
      history: input.history,
      message: input.message,
      mode: "widget",
      notifier: createHandoffNotifier(resolveNotifier(), { env: process.env }),
      orderNotifier: resolveOrderNotifier(),
    });
    return {
      text: run.buffered.text,
      handoff: run.handoff,
      usage: { inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens },
      toolCalls: run.debug.toolCalls,
    };
  };
}

function toSettings(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function decryptCreds(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string") return null;
  try {
    const obj = decryptCredential<Record<string, unknown>>(raw);
    return typeof obj === "object" && obj !== null && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the WhatsApp channel_connection for a business phone_number_id
 * (external_ref). The webhook is unauthenticated and only knows the number, so it
 * reads cross-tenant on the BYPASSRLS dispatcher role (§3 — same pattern as the
 * §11.3 Telegram platform webhook), decrypts the credentials, and hands the
 * dispatcher a (tenant, connection) pair whose durable writes run inside withTenant.
 */
async function resolveWhatsAppConnection(phoneNumberId: string): Promise<ChannelResolution> {
  const { and, eq } = drizzleOperators();
  const rows = await dangerouslyCrossTenantDb()
    .select({
      id: channelConnections.id,
      tenantId: channelConnections.tenantId,
      platform: channelConnections.platform,
      externalRef: channelConnections.externalRef,
      status: channelConnections.status,
      credentials: channelConnections.credentials,
    })
    .from(channelConnections)
    .where(and(eq(channelConnections.platform, "whatsapp"), eq(channelConnections.externalRef, phoneNumberId)))
    .limit(1);
  const row = rows[0];
  if (!row) return { ok: false, reason: "not_found" };

  const platform = channelPlatformSchema.safeParse(row.platform);
  if (!platform.success || platform.data !== "whatsapp") return { ok: false, reason: "platform_mismatch" };
  if (row.status !== "active") return { ok: false, reason: "disabled" };

  const credentials = decryptCreds(row.credentials);
  if (credentials === null) return { ok: false, reason: "invalid_credentials" };

  const tRows = await dangerouslyCrossTenantDb()
    .select({
      id: tenants.id,
      name: tenants.name,
      agentPaused: tenants.agentPaused,
      litellmKey: tenants.litellmKey,
      settings: tenants.settings,
    })
    .from(tenants)
    .where(eq(tenants.id, row.tenantId))
    .limit(1);
  const t = tRows[0];
  if (!t) return { ok: false, reason: "not_found" };

  const tenant: ChannelTenant = {
    id: t.id,
    name: t.name,
    agentPaused: t.agentPaused,
    litellmKey: t.litellmKey,
    settings: toSettings(t.settings),
  };
  const connection: ChannelConnection = {
    id: row.id,
    tenantId: row.tenantId,
    platform: "whatsapp",
    externalRef: row.externalRef,
    status: row.status,
    credentials,
  };
  return { ok: true, tenant, connection };
}

/**
 * At-least-once idempotency: insert-first into webhook_events(provider='meta',
 * event_id=wamid) on the app pool (no RLS). A Meta re-delivery of the same
 * message id is a no-op (returns false → the dispatcher skips it).
 */
async function markWhatsAppInbound(messageId: string): Promise<boolean> {
  const inserted = await getAppDb()
    .insert(webhookEvents)
    .values({ provider: "meta", eventId: `wa:${messageId}`, payload: { wamid: messageId } })
    .onConflictDoNothing()
    .returning({ provider: webhookEvents.provider });
  return inserted.length > 0;
}
