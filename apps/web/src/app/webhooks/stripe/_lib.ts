/**
 * Stripe webhook processing (SPEC §5.2/§14.5), factored out of route.ts so the
 * signature + idempotency logic is unit-testable with a locally-signed event
 * (constructEvent needs only the webhook secret, not a live Stripe key).
 *
 * Flow: verify signature → hand the VERIFIED event to @chaty/core.handleStripeEvent
 * (insert-first webhook_events idempotency → idempotent credit grant that commits
 * before the 200, §5.2 → best-effort budget ratchet, §5.4). The Stripe SDK stays
 * on this side of the boundary; the money logic is SDK-agnostic in core.
 */
import type Stripe from "stripe";
import { handleStripeEvent } from "@chaty/core";
// Relative (not "@/") value imports: vitest does not resolve the tsconfig "@/*"
// alias for runtime imports in these webhook _libs (see runner.ts). observability
// is a zero-cost no-op until SENTRY_DSN is set.
import { captureServerException } from "../../../lib/observability";
import { createLogger, errorFields, LOG_SOURCE } from "../../../lib/log";

const webhookLog = createLogger(LOG_SOURCE.webhookStripe);

export interface StripeWebhookDeps {
  /** null when STRIPE_SECRET_KEY is unset (key-gated). */
  stripe: Stripe | null;
  /** STRIPE_WEBHOOK_SECRET — required to verify signatures. */
  webhookSecret: string | undefined;
}

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Verify and process one webhook delivery. Returns the HTTP status + JSON body
 * the route sends. Never throws for expected failures:
 *   - 503 billing_not_configured  → no Stripe key / webhook secret
 *   - 400 missing_signature       → no stripe-signature header
 *   - 400 invalid_signature       → constructEvent rejected the payload
 *   - 200                         → verified (credited / deduped / ignored)
 *   - 500 processing_error        → unexpected error AFTER verification; Stripe
 *                                    retries, and the grant is idempotent
 */
export async function processStripeWebhook(
  rawBody: string,
  signature: string | null,
  deps: StripeWebhookDeps,
): Promise<WebhookResponse> {
  if (!deps.stripe || !deps.webhookSecret) {
    return {
      status: 503,
      body: { error: "billing_not_configured", message: "Stripe webhook is not configured." },
    };
  }
  if (!signature) {
    return { status: 400, body: { error: "missing_signature" } };
  }

  let event: Stripe.Event;
  try {
    // Async variant: uses Web Crypto when available, Node crypto otherwise —
    // safe on any runtime. Requires the RAW body exactly as received.
    event = await deps.stripe.webhooks.constructEventAsync(rawBody, signature, deps.webhookSecret);
  } catch (error) {
    return {
      status: 400,
      body: {
        error: "invalid_signature",
        message: error instanceof Error ? error.message : "Signature verification failed.",
      },
    };
  }

  try {
    const result = await handleStripeEvent(event);
    return {
      status: 200,
      body: {
        received: true,
        deduped: result.deduped,
        credited: result.credited,
      },
    };
  } catch (error) {
    // Post-verification failure (e.g. DB down mid-grant). Return 500 so Stripe
    // retries; webhook_events stays unprocessed and the grant is idempotent, so
    // the retry re-drives it without double-crediting. This 5xx never reaches
    // Next's onRequestError (the route maps it to a JSON body), so route it to
    // Sentry explicitly (§14.5). event.type is opaque, never PII.
    webhookLog.error("processing_error", { eventType: event.type, ...errorFields(error) });
    captureServerException(error, { tags: { source: "stripe_webhook", event_type: event.type } });
    return { status: 500, body: { error: "processing_error" } };
  }
}
