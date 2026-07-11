/**
 * Sentry error-tracking wiring for the web app (SPEC §14.5 — the final-audit
 * "no Sentry / error tracking" gap).
 *
 * DORMANT-WITH-ZERO-COST until SENTRY_DSN is set. The `@sentry/nextjs` runtime is
 * imported ONLY lazily, and only after the SENTRY_DSN check passes — the static
 * import here is TYPE-ONLY (erased at compile time). So when the DSN is unset
 * (production today, and the isolation suite), the SDK is never loaded or
 * compiled into the app graph: the app behaves and builds exactly as before,
 * and the founder activates error tracking purely by providing SENTRY_DSN.
 *
 * PII posture (CLAUDE.md iron rule 6 / SPEC §14.6): scrubEvent() strips request
 * bodies, cookies, and credential-bearing headers before any event leaves the
 * process, and sendDefaultPii stays false — so no customer message text and no
 * secrets (session cookies, webhook signing secrets, API keys) are ever
 * transmitted to Sentry. Only opaque ids (tenant_id / conversation_id) are
 * attached, as tags, where a request has resolved them.
 */
import type { ErrorEvent } from "@sentry/nextjs";

/** True once SENTRY_DSN is present — the single activation switch. */
export function sentryEnabled(): boolean {
  return Boolean(process.env["SENTRY_DSN"]);
}

/**
 * Header names that must never reach Sentry: session/auth material and the
 * webhook-signing secrets chaty verifies (§14.5). Compared lower-cased.
 */
const SENSITIVE_HEADERS = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-telegram-bot-api-secret-token",
  "x-hub-signature",
  "x-hub-signature-256",
  "x-wc-webhook-signature",
  "x-shopify-hmac-sha256",
  "stripe-signature",
]);

/**
 * beforeSend scrubber shared by the server + edge configs. Pure (no SDK runtime),
 * so it stays out of the dormant graph. Removes anything that could carry a
 * customer message body or a credential:
 *  - request.data    → POST bodies (the widget chat text lives here)
 *  - request.cookies → session tokens
 *  - sensitive request headers → auth + webhook signatures (redacted, not sent)
 *  - the user object → may hold ip / email
 */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    const headers = event.request.headers;
    if (headers) {
      for (const key of Object.keys(headers)) {
        if (SENSITIVE_HEADERS.has(key.toLowerCase())) headers[key] = "[redacted]";
      }
    }
  }
  // Drop user PII (ip / email / username); id-only tags are set explicitly.
  delete event.user;
  return event;
}

/** Init options shared by sentry.server.config.ts and sentry.edge.config.ts. */
export function baseSentryOptions() {
  return {
    dsn: process.env["SENTRY_DSN"],
    environment:
      process.env["SENTRY_ENVIRONMENT"] ?? process.env["NODE_ENV"] ?? "production",
    release: process.env["SENTRY_RELEASE"],
    // Errors-only by default: no performance tracing unless explicitly opted in.
    tracesSampleRate: 0,
    // Never let the SDK attach IPs / cookies / user data on its own.
    sendDefaultPii: false,
    beforeSend: scrubEvent,
  };
}

/**
 * Tag the current request's Sentry scope with the resolved tenant id — called
 * (awaited) from requireTenant() so any exception captured later in the same
 * request carries it. tenant_id is an opaque uuid, not PII. Zero-cost no-op when
 * the DSN is unset (returns before loading the SDK).
 */
export async function tagTenantScope(tenantId: string): Promise<void> {
  if (!sentryEnabled()) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.getCurrentScope().setTag("tenant_id", tenantId);
}

/** Tag the current scope with a conversation id (widget / channel paths). */
export async function tagConversationScope(conversationId: string): Promise<void> {
  if (!sentryEnabled()) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.getCurrentScope().setTag("conversation_id", conversationId);
}

/**
 * Capture a server-side exception the app has CAUGHT and mapped to a 5xx (so
 * Next's onRequestError never sees it — see guardResponse). Fire-and-forget: the
 * caller is a sync response builder, and the long-running server delivers the
 * event a tick later. Zero-cost no-op when the DSN is unset.
 */
export function captureServerException(
  error: unknown,
  context?: { tenantId?: string; conversationId?: string },
): void {
  if (!sentryEnabled()) return;
  void (async () => {
    const Sentry = await import("@sentry/nextjs");
    Sentry.withScope((scope) => {
      if (context?.tenantId) scope.setTag("tenant_id", context.tenantId);
      if (context?.conversationId) scope.setTag("conversation_id", context.conversationId);
      Sentry.captureException(error);
    });
  })();
}
