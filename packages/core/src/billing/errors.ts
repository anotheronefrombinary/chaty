/**
 * Billing-specific errors. The generic domain errors (validation/conflict/…)
 * come from ../products/errors (CoreError); this file adds the one billing needs
 * that has no CoreError equivalent: the key-gating signal.
 */

/**
 * Thrown by the Stripe-touching paths (createCheckoutSession, the webhook) when
 * STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET is absent. Same key-gating pattern
 * as the OpenAI/LiteLLM key: the ledger, usage, budget, and adjustment paths all
 * work WITHOUT Stripe — only the real Checkout/webhook require the keys. Routes
 * map this to 503 `billing_not_configured` (a config gap, not a client error).
 */
export class BillingNotConfigured extends Error {
  readonly code = "billing_not_configured" as const;

  constructor(message = "Billing is not configured (no Stripe key set).") {
    super(message);
    this.name = "BillingNotConfigured";
  }
}

/** Duck-typed check (survives duplicated module instances across bundles). */
export function isBillingNotConfigured(value: unknown): value is BillingNotConfigured {
  return (
    value instanceof BillingNotConfigured ||
    (typeof value === "object" &&
      value !== null &&
      (value as { name?: unknown }).name === "BillingNotConfigured")
  );
}
