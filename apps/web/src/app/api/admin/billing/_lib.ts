/**
 * Stripe glue for the billing routes. The Stripe Node SDK lives in apps/web (it
 * is not a dependency of @chaty/core), so getStripe() and createCheckoutSession()
 * live here; the SDK-agnostic money logic (packs, grant, budget, webhook
 * settlement) lives in @chaty/core.
 *
 * Key-gating (same pattern as the OpenAI/LiteLLM key): real Checkout requires
 * STRIPE_SECRET_KEY. Absent → BillingNotConfigured → the route returns 503
 * `billing_not_configured`. The ledger/usage/adjustment paths work without it.
 */
import Stripe from "stripe";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  BillingNotConfigured,
  getCreditPack,
  isBillingNotConfigured,
  isCoreError,
  type CoreError,
} from "@chaty/core";
import { guardResponse } from "@/lib/guard";

/** Stripe client from STRIPE_SECRET_KEY, or null when unset (key-gated). */
export function getStripe(env: NodeJS.ProcessEnv = process.env): Stripe | null {
  const key = env.STRIPE_SECRET_KEY;
  return key ? new Stripe(key) : null;
}

export interface CheckoutResult {
  url: string;
  sessionId: string;
}

/**
 * Create a Stripe Checkout session for a credit pack. The amount and credits are
 * derived SERVER-SIDE from CREDIT_PACKS by id — the client only names a pack, so
 * it can never set its own price or credit count (CLAUDE.md: server recomputes
 * money). The purchase is tagged with metadata {tenant_id, credits, pack_id};
 * the webhook re-derives credits from pack_id and grants idempotently on
 * `checkout.session.completed`.
 *
 * Throws BillingNotConfigured when Stripe or the success/cancel URLs are unset.
 */
export async function createCheckoutSession(
  tenantId: string,
  packId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckoutResult> {
  const pack = getCreditPack(packId);
  if (!pack) {
    // Should be unreachable — the route validates packId with packIdSchema first.
    throw new BillingNotConfigured(`unknown credit pack: ${packId}`);
  }
  const stripe = getStripe(env);
  if (!stripe) throw new BillingNotConfigured();

  const successUrl = env.BILLING_SUCCESS_URL;
  const cancelUrl = env.BILLING_CANCEL_URL;
  if (!successUrl || !cancelUrl) {
    throw new BillingNotConfigured(
      "BILLING_SUCCESS_URL / BILLING_CANCEL_URL are not configured.",
    );
  }

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: pack.currency,
          unit_amount: pack.priceCents, // server-owned; never from the client
          product_data: { name: pack.label },
        },
      },
    ],
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: tenantId,
    metadata: {
      tenant_id: tenantId,
      credits: String(pack.credits),
      pack_id: pack.id,
    },
  });

  if (!session.url) {
    throw new Error("Stripe returned a checkout session without a URL.");
  }
  return { url: session.url, sessionId: session.id };
}

const CORE_ERROR_STATUS: Record<CoreError["code"], number> = {
  validation: 400,
  conflict: 409,
  not_found: 404,
  config: 422,
  unprocessable: 422,
};

/**
 * Route error mapping for billing (mirrors documents/_lib.ts, plus
 * BillingNotConfigured → 503):
 *   BillingNotConfigured → 503 billing_not_configured (key-gating, not a client error)
 *   ZodError             → 400 invalid_input
 *   CoreError            → its mapped status
 *   GuardError / other   → via guardResponse (401/403/404/500)
 */
export async function withBillingRouteErrors(
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Response) return error;
    if (isBillingNotConfigured(error)) {
      return NextResponse.json(
        { error: "billing_not_configured", message: error.message },
        { status: 503 },
      );
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          error: "invalid_input",
          message: "Validation failed.",
          issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        { status: 400 },
      );
    }
    if (isCoreError(error)) {
      return NextResponse.json(
        { error: error.code, message: error.message },
        { status: CORE_ERROR_STATUS[error.code] },
      );
    }
    return guardResponse(error);
  }
}

/** Parse the JSON body or throw a ready 400 Response. */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw NextResponse.json(
      { error: "invalid_json", message: "Request body must be JSON." },
      { status: 400 },
    );
  }
}
