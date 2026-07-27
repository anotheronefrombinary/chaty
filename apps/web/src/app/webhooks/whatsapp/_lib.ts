/**
 * WhatsApp Business Cloud API webhook processing (SPEC §11.1, Meta). Factored out
 * of route.ts so signature verification, connection resolution, dispatch, and the
 * outbound reply are unit-testable without a Next request (mirrors the §11.3
 * Telegram platform webhook _lib the task points at).
 *
 * ONE Meta app fans EVERY tenant's WhatsApp number into this single callback URL,
 * so the flow is app-level then per-number:
 *  - GET  → hub.challenge handshake (WHATSAPP_VERIFY_TOKEN), verified by the adapter.
 *  - POST → X-Hub-Signature-256 HMAC over the RAW body (WHATSAPP_APP_SECRET),
 *    verified BEFORE the body is trusted (the HMAC key is app-level, not per
 *    tenant). Then each change.value is routed by its metadata.phone_number_id to
 *    the owning channel_connection (cross-tenant resolve → decrypt), the message
 *    is dispatched through the SAME agent as the widget, and the vetted reply is
 *    sent back via the Graph API. Every durable write happens inside withTenant
 *    (resolve/dispatch handle that); the webhook itself only reads cross-tenant.
 *
 * At-least-once safe: Meta retries deliveries, so each customer message id (wamid)
 * is marked once via an injected idempotency hook — a retry is a no-op, never a
 * double charge or double reply.
 *
 * ⚠️ DORMANT: `adapter` is null until the WhatsApp channel is armed
 * (WHATSAPP_CHANNEL_ENABLED) AND the core module is wired onto the registry — a
 * null adapter answers a clean "not available", never a crash. See
 * docs/ops/meta-review.md (Meta App Review + the Jan-2026 AI-chatbot policy).
 */
import {
  dispatchInbound,
  markNeedsReauth as markConnectionNeedsReauth,
  type ChannelAdapter,
  type ChannelAgentRunner,
  type ChannelConnection,
  type ChannelDispatchResult,
  type ChannelResolution,
  type ChannelTenant,
  type ChannelWebhookRequest,
  type NormalizedInbound,
} from "@chaty/core";
// Relative value imports (vitest doesn't resolve "@/*" for runtime imports here).
import { captureServerException } from "../../../lib/observability";
import { createLogger, errorFields, LOG_SOURCE } from "../../../lib/log";

const channelLog = createLogger(LOG_SOURCE.channelWhatsapp);

/** The dispatchInbound surface the webhook depends on (injected for offline tests). */
export type WhatsAppDispatch = (args: {
  tenant: ChannelTenant;
  connection: ChannelConnection;
  inbound: NormalizedInbound;
  runAgent: ChannelAgentRunner;
}) => Promise<ChannelDispatchResult>;

export interface WhatsAppWebhookDeps {
  /** The registered WhatsApp adapter, or null when the channel is dormant/unwired. */
  adapter: ChannelAdapter | null;
  /** Resolve a channel_connection by its business phone_number_id (external_ref). */
  resolveConnection: (phoneNumberId: string) => Promise<ChannelResolution>;
  /** runAgent wrapper (mode:'widget' + notifiers) — the SAME agent as the widget. */
  runAgent: ChannelAgentRunner;
  /** Route into the shared agent (default: core dispatchInbound). Injected in tests. */
  dispatch?: WhatsAppDispatch;
  /**
   * Idempotency gate: returns true iff `messageId` (wamid) is NEW and should be
   * processed, false if it was already handled (Meta re-delivery). Default: always
   * new (tests / when no store is wired).
   */
  markInbound?: (messageId: string) => Promise<boolean>;
  /**
   * Whole-branch review item 3: flip a connection to `needs_reauth` on a
   * Graph-190 send failure — mirrors the sibling Meta webhook's own
   * markNeedsReauth dep (see its doc comment). Best-effort, secret-free.
   * Default: @chaty/core's markNeedsReauth.
   */
  markNeedsReauth?: (tenantId: string, id: string) => Promise<void>;
  env?: Record<string, string | undefined>;
}

export interface WhatsAppVerificationResult {
  status: number;
  /** Plain-text body Meta expects back (the raw hub.challenge) on success. */
  body: string;
}

export interface WhatsAppWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * GET verification handshake. On success returns the raw hub.challenge (the route
 * responds 200 text/plain with exactly this). A dormant adapter or a bad token
 * answers 403 — Meta only sends this during setup, after the channel is armed.
 */
export async function handleWhatsAppVerification(
  query: Record<string, string | undefined>,
  deps: Pick<WhatsAppWebhookDeps, "adapter" | "env">,
): Promise<WhatsAppVerificationResult> {
  if (!deps.adapter) return { status: 403, body: "" };
  const verdict = await deps.adapter.verifyWebhook({
    method: "GET",
    headers: {},
    rawBody: "",
    query,
    connection: PLACEHOLDER_CONNECTION,
    env: deps.env ?? process.env,
  });
  if (verdict.ok && typeof verdict.challengeResponse === "string") {
    return { status: 200, body: verdict.challengeResponse };
  }
  return { status: 403, body: "" };
}

/**
 * POST delivery. Verifies the signature, then routes every message to its tenant
 * connection, dispatches, and replies. Returns 401 for a bad/absent signature (no
 * side effects); 200 for everything else (Meta must not hammer a permanent
 * condition — a per-message failure is logged, not retried into a storm).
 */
export async function handleWhatsAppWebhook(
  rawBody: string,
  headers: Record<string, string | null | undefined>,
  deps: WhatsAppWebhookDeps,
): Promise<WhatsAppWebhookResult> {
  const env = deps.env ?? process.env;

  // (0) dormant / unwired → clean no-op (never a crash).
  if (!deps.adapter) {
    return { status: 503, body: { error: "whatsapp_not_available" } };
  }
  const adapter = deps.adapter;

  // (1) signature — verified from the RAW body + app secret (env), no connection.
  const verdict = await adapter.verifyWebhook({
    method: "POST",
    headers,
    rawBody,
    query: {},
    connection: PLACEHOLDER_CONNECTION,
    env,
  });
  if (!verdict.ok) {
    return { status: 401, body: { error: verdict.reason ?? "invalid_signature" } };
  }

  // (2) parse — a signed-but-malformed body will not fix on retry → 200 no-op.
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { status: 200, body: { ok: true, error: "invalid_body" } };
  }

  const markInbound = deps.markInbound ?? (async () => true);
  const dispatch = deps.dispatch ?? dispatchInbound;
  let replied = 0;
  let skipped = 0;

  // (3) route each change.value by phone_number_id → resolve → dispatch → send.
  for (const { phoneNumberId, value } of eachChangeValue(body)) {
    if (!phoneNumberId) {
      skipped++;
      continue;
    }
    let resolution: ChannelResolution;
    try {
      resolution = await deps.resolveConnection(phoneNumberId);
    } catch (err) {
      channelLog.error("resolve_error", { phoneNumberId, ...errorFields(err) });
      captureServerException(err, { tags: { source: "whatsapp_webhook" } });
      skipped++;
      continue;
    }
    if (!resolution.ok) {
      // Unknown number / disabled / bad credential → clean skip (no crash).
      skipped++;
      continue;
    }
    const { tenant, connection } = resolution;

    const messages: NormalizedInbound[] = adapter.parseInbound(value);
    for (const inbound of messages) {
      // Idempotency: skip a Meta re-delivery of the same wamid.
      if (inbound.externalMessageId) {
        const fresh = await markInbound(inbound.externalMessageId).catch(() => true);
        if (!fresh) {
          skipped++;
          continue;
        }
      }
      try {
        const result = await dispatch({
          tenant,
          connection,
          inbound,
          runAgent: deps.runAgent,
        });
        if (result.status === "replied") {
          const send = await adapter.sendMessage(connection, inbound.externalUserId, result.text);
          if (!send.ok) {
            // Graceful: an outbound failure (incl. the 24h window) does not fail
            // the webhook — the reply is already persisted + charged; log and move on.
            channelLog.warn("send_failed", {
              tenantId: tenant.id,
              conversationId: result.conversationId,
              error: send.error,
            });
            // Item 3: a Graph 190 (invalid/expired token) means the merchant
            // revoked the app / changed their password — flip the row so the
            // panel surfaces Reconnect. Best-effort: never let this failure
            // affect the (already-failed) delivery outcome above.
            if (send.errorCode === 190) {
              const flip = deps.markNeedsReauth ?? markConnectionNeedsReauth;
              await flip(tenant.id, connection.id).catch((err: unknown) => {
                channelLog.warn("mark_needs_reauth_failed", { tenantId: tenant.id, ...errorFields(err) });
              });
            }
          }
          replied++;
        } else {
          // queued (human takeover) | skipped (agent paused / no credits) —
          // persisted, no reply owed.
          skipped++;
        }
      } catch (err) {
        // A genuine transient model/DB failure after the credit was refunded.
        // Swallow so a Meta retry does not re-dispatch already-handled siblings
        // in the same batch (the customer can re-ask); log + route to Sentry
        // (§14.5) so the swallowed failure is not invisible.
        channelLog.error("dispatch_error", { tenantId: tenant.id, ...errorFields(err) });
        captureServerException(err, { tenantId: tenant.id, tags: { source: "whatsapp_webhook" } });
        skipped++;
      }
    }
  }

  return { status: 200, body: { ok: true, replied, skipped } };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * A stand-in ChannelConnection for the app-level verify calls. WhatsApp's
 * verifyWebhook reads its secrets from env (one Meta app for all tenants) and
 * ignores req.connection, but the ChannelWebhookRequest contract requires the
 * field — this satisfies the type without implying a resolved tenant.
 */
const PLACEHOLDER_CONNECTION: ChannelWebhookRequest["connection"] = {
  id: "",
  tenantId: "",
  platform: "whatsapp",
  externalRef: null,
  status: "active",
  credentials: {},
};

/** Walk a webhook body → each change.value plus its metadata.phone_number_id. */
function eachChangeValue(body: unknown): Array<{ phoneNumberId: string | undefined; value: unknown }> {
  const out: Array<{ phoneNumberId: string | undefined; value: unknown }> = [];
  if (!isRecord(body)) return out;
  const entry = body["entry"];
  if (!Array.isArray(entry)) return out;
  for (const e of entry) {
    if (!isRecord(e)) continue;
    const changes = e["changes"];
    if (!Array.isArray(changes)) continue;
    for (const ch of changes) {
      if (!isRecord(ch)) continue;
      const value = ch["value"];
      if (!isRecord(value)) continue;
      const meta = value["metadata"];
      const phoneNumberId = isRecord(meta) && typeof meta["phone_number_id"] === "string"
        ? (meta["phone_number_id"] as string)
        : undefined;
      out.push({ phoneNumberId, value });
    }
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
