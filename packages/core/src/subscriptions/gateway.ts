/**
 * SPEC §11.5 — the gateway-agnostic subscription abstraction.
 *
 * ⚠️ The founder is NOT using Stripe Billing. A merchant-of-record
 * (Paddle / Lemon Squeezy / regional) is chosen LATER and handles recurring
 * charges + global sales tax. So this interface is deliberately abstract: a
 * concrete gateway plugs in when it lands, implementing only the methods it
 * supports. Until then the ManualGateway (./manual) sets plans directly for
 * pilots with NO charge.
 *
 * The credit ledger (@chaty/core/billing) is already gateway-agnostic; the
 * monthly allowance rides it (./allowance). Nothing here touches Stripe.
 */
import { tenants } from "@chaty/db";
import { z } from "zod";
import type { PlanId } from "../plans/config";

/** Full tenant row shape a gateway may read (id, plan, subscription_id, …). */
export type GatewayTenant = typeof tenants.$inferSelect;

/** Gateway-reported subscription standing — mirrors tenants.subscription_status. */
export const SUBSCRIPTION_STATUSES = [
  "active",
  "past_due",
  "canceled",
  "trialing",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
export const subscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUSES);

/** True for statuses in which the monthly allowance should keep flowing. */
export function isGoodStanding(status: string): boolean {
  return status === "active" || status === "trialing";
}

/**
 * A NORMALIZED subscription event. Each concrete gateway parses + verifies its
 * own webhook (signatures etc., in apps/web) and hands applyWebhook this shape,
 * so the core settlement logic is provider-independent. `type` is a coarse,
 * gateway-agnostic verb; `raw` keeps the original for logging/debugging.
 */
export interface SubscriptionGatewayEvent {
  /** e.g. 'subscription.activated' | 'subscription.updated' | 'subscription.canceled' | 'subscription.payment_failed'. */
  type: string;
  /** Which tenant (resolved from the gateway's customer/subscription metadata). */
  tenantId?: string;
  /** External subscription id to persist on tenants.subscription_id. */
  subscriptionId?: string;
  /** Target plan for this event (activation/upgrade/downgrade). */
  planId?: PlanId;
  /** Reported standing after this event. */
  status?: SubscriptionStatus;
  /** When the (new) current period ends. */
  periodEnd?: Date;
  /** The original provider payload, for audit/debugging. */
  raw?: unknown;
}

/** What createCheckout returns — a hosted URL to redirect the owner to. */
export interface CheckoutSession {
  url: string;
}

/**
 * The gateway-agnostic subscription port. EVERY method is optional: a gateway
 * implements only what it supports (the ManualGateway supports none of the
 * payment methods — it sets plans directly). The recurring-charge + tax methods
 * light up only when a real merchant-of-record is wired.
 */
export interface SubscriptionGateway {
  /** Stable id: 'manual' | 'paddle' | 'lemonsqueezy' | … (for logging/routing). */
  readonly id: string;

  /** Start a hosted checkout for an owner-initiated upgrade to `planId`. */
  createCheckout?(tenant: GatewayTenant, planId: PlanId): Promise<CheckoutSession>;

  /** URL to the gateway's customer/billing portal (manage card, invoices, tax). */
  portalUrl?(tenant: GatewayTenant): Promise<string | null>;

  /** Cancel the tenant's subscription at the gateway. */
  cancel?(tenant: GatewayTenant): Promise<void>;

  /** Settle a verified, normalized webhook event into our plan/subscription state. */
  applyWebhook?(event: SubscriptionGatewayEvent): Promise<void>;
}
