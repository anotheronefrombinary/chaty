/**
 * Shared Meta (Messenger + Instagram DM) webhook processing (SPEC §11.1 —
 * "one Meta app for both"). Factored out of route.ts so the GET challenge, the
 * X-Hub-Signature-256 verification, per-page connection resolution, and the
 * inbound→agent→send loop are unit-testable without a Next request. The real
 * notifier/runAgent wiring lives in route.ts (it pulls the `@/lib/*` helpers,
 * which are erased-friendly only as types here) so THIS module imports nothing
 * that a test can't resolve.
 *
 * ONE Meta app = ONE shared callback URL for BOTH platforms and ALL tenants, so
 * this webhook is app-level, not per-connection:
 *   - GET  → subscription handshake: echo `hub.challenge` when `hub.mode` +
 *            `hub.verify_token` match the app's env-configured token.
 *   - POST → verify `X-Hub-Signature-256` (HMAC of the RAW body under the app
 *            secret) BEFORE trusting anything, then route each webhook `entry`
 *            to a tenant by the page/IG id (`entry.id` → channel_connections
 *            .external_ref, resolved cross-tenant on the BYPASSRLS dispatcher
 *            role, §3) and run it through the SAME agent as the widget.
 *
 * DORMANT (scope): not launchable until Meta App Review grants
 * `pages_messaging` / `instagram_manage_messages` AND the integrator re-exports
 * the core adapters so they register. With no META_APP_SECRET, no registered
 * adapter, or no matching connection, every path is a clean no-op / failed
 * verification — never a crash.
 *
 * Verification here is deliberately env-based and adapter-independent (it must
 * work during Meta's app setup handshake, before any tenant connection exists),
 * so it re-implements the ~10-line HMAC/challenge that also lives in the core
 * adapter (packages/core/src/channels/messenger/meta.ts). Both are covered by
 * tests — keep the two in sync.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  decryptCredential,
  drizzleOperators,
  markNeedsReauth as markConnectionNeedsReauth,
  type ChannelAdapter,
  type ChannelAgentRunner,
  type ChannelConnection,
  type ChannelDispatchResult,
  type ChannelTenant,
  type DispatchInboundInput,
} from "@chaty/core";
import { channelConnections, dangerouslyCrossTenantDb, tenants } from "@chaty/db";
// Relative value imports (vitest doesn't resolve "@/*" for runtime imports here).
import { captureServerException } from "../../../lib/observability";
import { createLogger, errorFields, LOG_SOURCE } from "../../../lib/log";

const channelLog = createLogger(LOG_SOURCE.channelMeta);

/** The two Meta channels this webhook serves. */
export type MetaPlatform = "messenger" | "instagram";

/** A resolved (tenant, decrypted-connection) pair for one page/IG account. */
export interface MetaConnectionResolution {
  tenant: ChannelTenant;
  connection: ChannelConnection;
}

export interface MetaWebhookRequest {
  method: string;
  query: Record<string, string | undefined>;
  rawBody: string;
  headers: Record<string, string | null | undefined>;
}

export interface MetaWebhookResponse {
  status: number;
  /** text/plain challenge echo (GET handshake); JSON `body` otherwise. */
  challenge?: string;
  body?: Record<string, unknown>;
}

export interface MetaWebhookDeps {
  /** Meta app secret (app-level); null → DORMANT, POSTs refused. */
  appSecret: string | null;
  /** GET-handshake verify token (app-level); null → handshake refused. */
  verifyToken: string | null;
  /** Resolve the adapter for a platform (default: the process-wide registry). */
  getAdapter: (platform: MetaPlatform) => ChannelAdapter | undefined;
  /** Resolve the (tenant, connection) that owns a page/IG id (cross-tenant read). */
  resolveConnection: (platform: MetaPlatform, pageId: string) => Promise<MetaConnectionResolution | null>;
  /** The agent runner (wraps @chaty/agent runAgent, mode 'widget'), forwarded to dispatch. */
  runAgent: ChannelAgentRunner;
  /** Route one normalized inbound through the shared agent core (default: core dispatchInbound). */
  dispatch: (input: DispatchInboundInput) => Promise<ChannelDispatchResult>;
  /**
   * Idempotency guard: given a message id (mid), return true if it was ALREADY
   * processed (skip it). Meta webhooks are at-least-once; the default is a
   * webhook_events insert-first on the app pool (route.ts).
   */
  dedupe: (eventId: string) => Promise<boolean>;
  /**
   * Whole-branch review item 3: flip a connection to `needs_reauth` on a
   * Graph-190 send failure — the only place that lifecycle transition is
   * actually observable (every SP1 connect row has expires_at: null, C6, so
   * the token-refresh sweep never sees it). Best-effort: a failure here must
   * never break message delivery (see the try/catch around the call below).
   * Optional, defaulting to @chaty/core's markNeedsReauth, so it need not be
   * supplied by every existing test's deps object.
   */
  markNeedsReauth?: (tenantId: string, id: string) => Promise<void>;
  env: Record<string, string | undefined>;
}

// ---------------------------------------------------------------------------
// Env accessors (app-level Meta secrets)
// ---------------------------------------------------------------------------

export function metaAppSecret(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.META_APP_SECRET?.trim();
  return v ? v : null;
}
export function metaVerifyToken(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  return v ? v : null;
}

// ---------------------------------------------------------------------------
// App-level verification (mirrors core meta.ts — see file header)
// ---------------------------------------------------------------------------

function verifySignature(rawBody: string, signatureHeader: string | null | undefined, appSecret: string): boolean {
  if (!signatureHeader || !appSecret) return false;
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function verifyChallenge(
  query: Record<string, string | undefined>,
  verifyToken: string | null,
): { ok: boolean; challenge?: string; reason?: string } {
  if (query["hub.mode"] !== "subscribe") return { ok: false, reason: "bad_mode" };
  if (!verifyToken || query["hub.verify_token"] !== verifyToken) return { ok: false, reason: "bad_verify_token" };
  const challenge = query["hub.challenge"];
  if (challenge === undefined) return { ok: false, reason: "no_challenge" };
  return { ok: true, challenge };
}

function objectToPlatform(object: unknown): MetaPlatform | null {
  if (object === "page") return "messenger";
  if (object === "instagram") return "instagram";
  return null;
}

function idString(v: unknown): string | undefined {
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Verify + dispatch one Meta webhook delivery. Meta re-delivers on any non-2xx,
 * and this webhook has no inbound-idempotency guard, so post-verification
 * processing errors are caught per-message and answered 200 (the inbound is
 * already persisted by dispatchInbound and any reserved credit already
 * refunded) rather than 5xx — a retry would re-charge/re-reply already-handled
 * messages. Only pre-dispatch failures (bad signature, not configured) get a
 * non-200.
 */
export async function handleMetaWebhook(
  req: MetaWebhookRequest,
  deps: MetaWebhookDeps,
): Promise<MetaWebhookResponse> {
  if (req.method.toUpperCase() === "GET") {
    const r = verifyChallenge(req.query, deps.verifyToken);
    if (r.ok && r.challenge !== undefined) return { status: 200, challenge: r.challenge };
    return { status: 403, body: { error: r.reason ?? "challenge_failed" } };
  }

  // POST — verify the app-level signature before trusting the body.
  if (!deps.appSecret) return { status: 503, body: { error: "meta_not_configured" } };
  if (!verifySignature(req.rawBody, req.headers["x-hub-signature-256"], deps.appSecret)) {
    return { status: 401, body: { error: "invalid_signature" } };
  }

  let payload: { object?: unknown; entry?: unknown };
  try {
    payload = JSON.parse(req.rawBody);
  } catch {
    return { status: 400, body: { error: "invalid_body" } };
  }

  const platform = objectToPlatform(payload?.object);
  if (!platform) return { status: 200, body: { ok: true, ignored: "unknown_object" } };

  const adapter = deps.getAdapter(platform);
  if (!adapter) {
    // DORMANT: adapters not registered (barrel not wired / not launched yet).
    return { status: 200, body: { ok: true, ignored: "adapter_not_registered", platform } };
  }

  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  let handled = 0;
  let delivered = 0;

  for (const entry of entries) {
    const pageId = idString((entry as { id?: unknown } | undefined)?.id);
    if (!pageId) continue;

    let resolution: MetaConnectionResolution | null;
    try {
      resolution = await deps.resolveConnection(platform, pageId);
    } catch (err) {
      channelLog.error("connection_resolution_error", { platform, ...errorFields(err) });
      captureServerException(err, { tags: { source: "meta_webhook", platform } });
      continue;
    }
    if (!resolution) continue; // not our page, disabled, or undecryptable credential

    const inbounds = adapter.parseInbound({ object: payload.object, entry: [entry] });
    for (const inbound of inbounds) {
      // At-least-once: skip a message id we already processed (no re-charge/re-reply).
      if (inbound.externalMessageId) {
        let seen = false;
        try {
          seen = await deps.dedupe(inbound.externalMessageId);
        } catch (err) {
          channelLog.error("dedupe_error", { platform, ...errorFields(err) });
        }
        if (seen) continue;
      }
      handled++;
      try {
        const result = await deps.dispatch({
          tenant: resolution.tenant,
          connection: resolution.connection,
          inbound,
          runAgent: deps.runAgent,
        });
        if (result.status === "replied" && result.text) {
          const sendRes = await adapter.sendMessage(resolution.connection, inbound.externalUserId, result.text);
          if (sendRes.ok) {
            delivered++;
          } else {
            channelLog.warn("send_failed", { platform, error: sendRes.error });
            // Item 3: a Graph 190 (invalid/expired token) means the merchant
            // revoked the app / changed their password — flip the row so the
            // panel surfaces Reconnect. Best-effort: never let this failure
            // affect the (already-failed) delivery outcome above.
            if (sendRes.errorCode === 190) {
              const flip = deps.markNeedsReauth ?? markConnectionNeedsReauth;
              await flip(resolution.tenant.id, resolution.connection.id).catch((err: unknown) => {
                channelLog.warn("mark_needs_reauth_failed", { platform, ...errorFields(err) });
              });
            }
          }
        }
      } catch (err) {
        // dispatchInbound persists the inbound + refunds any reserved credit
        // before rethrowing; swallow so Meta does not retry the whole batch. It
        // is still an unexpected failure — log it structured and route it to
        // Sentry (§14.5), which the swallowed 200 would otherwise hide.
        channelLog.error("dispatch_error", {
          platform,
          tenantId: resolution.tenant.id,
          ...errorFields(err),
        });
        captureServerException(err, {
          tenantId: resolution.tenant.id,
          tags: { source: "meta_webhook", platform },
        });
      }
    }
  }

  return { status: 200, body: { ok: true, handled, delivered } };
}

// ---------------------------------------------------------------------------
// Connection resolution (cross-tenant, dispatcher role) — the real default
// ---------------------------------------------------------------------------

/** Decrypt the stored ciphertext credentials into an object, or null on any failure. */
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
 * Default connection resolver: find the ACTIVE channel_connection whose
 * (platform, external_ref) matches the page/IG id, cross-tenant on the
 * dispatcher role (§3), then load its tenant and decrypt the credentials. The
 * one-store-per-(tenant,platform) unique index does not prevent two different
 * tenants claiming the same page; that is a genuine (rare) ambiguity — we take
 * the first active match and log when more than one exists.
 */
export async function resolveMetaConnection(
  platform: MetaPlatform,
  pageId: string,
): Promise<MetaConnectionResolution | null> {
  const { and, eq } = drizzleOperators();
  const rows = await dangerouslyCrossTenantDb()
    .select({
      id: channelConnections.id,
      tenantId: channelConnections.tenantId,
      externalRef: channelConnections.externalRef,
      status: channelConnections.status,
      credentials: channelConnections.credentials,
    })
    .from(channelConnections)
    .where(
      and(
        eq(channelConnections.platform, platform),
        eq(channelConnections.externalRef, pageId),
        eq(channelConnections.status, "active"),
      ),
    )
    .limit(2);
  if (rows.length === 0) return null;
  if (rows.length > 1) {
    channelLog.error("ambiguous_connection", { platform, pageId });
  }
  const row = rows[0]!;

  const credentials = decryptCreds(row.credentials);
  if (!credentials) return null;

  const tenantRows = await dangerouslyCrossTenantDb()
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
  const t = tenantRows[0];
  if (!t) return null;

  const settings =
    typeof t.settings === "object" && t.settings !== null && !Array.isArray(t.settings)
      ? (t.settings as Record<string, unknown>)
      : null;

  return {
    tenant: { id: t.id, name: t.name, agentPaused: t.agentPaused, litellmKey: t.litellmKey, settings },
    connection: {
      id: row.id,
      tenantId: row.tenantId,
      platform,
      externalRef: row.externalRef,
      status: row.status,
      credentials,
    },
  };
}

/** Turn a MetaWebhookResponse into a Fetch Response (GET renders as text/plain). */
export function renderMetaResponse(res: MetaWebhookResponse): Response {
  if (res.challenge !== undefined) {
    return new Response(res.challenge, { status: res.status, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return Response.json(res.body ?? { ok: true }, { status: res.status });
}
