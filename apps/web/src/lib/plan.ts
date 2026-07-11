/**
 * Client-side contract + display helpers for plan management (SPEC §11.5 / §15.2).
 * The ONLY module in apps/web that talks to /api/admin/plan. Plan limits, prices
 * and allowances live server-side (@chaty/core PLANS config) — the client fetches
 * the catalog and never hardcodes them (same rule as CREDIT_PACKS in billing.ts).
 *
 * Route shapes:
 *   GET  /api/admin/plan            → PlanStatusResponse
 *   POST /api/admin/plan/change {plan} → PlanChangeOutcome (200: redirect | gateway_pending)
 */
import { apiFetch } from "./api";

// ---------------------------------------------------------------------------
// Wire types (mirror the server shapes in app/api/admin/plan/_lib.ts)
// ---------------------------------------------------------------------------

export type PlanId = "trial" | "starter" | "pro";
export type PlanLimitKey =
  | "maxChannels"
  | "maxCatalogConnections"
  | "maxProducts"
  | "maxTeamSeats";
export type PlanChannel =
  | "widget"
  | "telegram"
  | "whatsapp"
  | "messenger"
  | "instagram";
export type IntegrationPlatform = "woocommerce" | "shopify" | "cscart";
export type PlanBooleanFeature = "playground" | "inbox";
export type SubscriptionStatus =
  | "active"
  | "past_due"
  | "canceled"
  | "trialing";

export interface SerializablePlan {
  id: PlanId;
  label: string;
  priceCents: number;
  currency: string;
  trialDays: number;
  monthlyCreditAllowance: number;
  channels: string[];
  integrations: string[];
  features: string[];
  limits: Record<PlanLimitKey, number>;
}

export interface PlanUsage {
  key: PlanLimitKey;
  current: number;
  limit: number;
}

export interface CurrentPlanStatus {
  plan: PlanId;
  planLabel: string;
  subscriptionStatus: string;
  planPeriodEnd: string | null;
  priceCents: number;
  currency: string;
  trialDays: number;
  monthlyAllowance: number;
  allowanceGrantedPeriod: string | null;
  usage: PlanUsage[];
  features: {
    channels: string[];
    integrations: string[];
    booleanFeatures: string[];
  };
}

export interface PlanStatusResponse {
  current: CurrentPlanStatus;
  plans: SerializablePlan[];
  gateway: { checkoutAvailable: boolean };
}

/**
 * Both outcomes of a change request come back 200: a hosted-checkout URL to
 * redirect to (once a gateway is wired) or the gateway_pending "contact us"
 * state. Anything else (401/403/…) throws an ApiError via apiFetch.
 */
export type PlanChangeOutcome =
  | { status: "redirect"; url: string }
  | { status: "gateway_pending"; message: string; requestedPlan: PlanId };

// ---------------------------------------------------------------------------
// Fetchers
// ---------------------------------------------------------------------------

export function getPlanStatus(): Promise<PlanStatusResponse> {
  return apiFetch<PlanStatusResponse>("/api/admin/plan");
}

export function requestPlanChange(plan: PlanId): Promise<PlanChangeOutcome> {
  return apiFetch<PlanChangeOutcome>("/api/admin/plan/change", {
    method: "POST",
    body: JSON.stringify({ plan }),
  });
}

// ---------------------------------------------------------------------------
// Pure display / policy helpers (unit-tested)
// ---------------------------------------------------------------------------

/** trial → starter → pro is the upgrade ladder (display order + upgrade logic). */
export const PLAN_LADDER: PlanId[] = ["trial", "starter", "pro"];

export function planLadderIndex(plan: string): number {
  return PLAN_LADDER.indexOf(plan as PlanId);
}

/** Is `to` higher on the ladder than `from`? (unknown ids sort as -1). */
export function isUpgrade(from: string, to: string): boolean {
  return planLadderIndex(to) > planLadderIndex(from);
}

/** The next plan up from `current`, or null if already at the top. */
export function recommendedUpgrade(current: string): PlanId | null {
  const i = planLadderIndex(current);
  return i >= 0 && i < PLAN_LADDER.length - 1 ? PLAN_LADDER[i + 1]! : null;
}

export type MeterLevel = "ok" | "warn" | "at" | "over";

/**
 * Where a usage count sits against its cap:
 *   over — past the limit (data drift / a limit that dropped on downgrade)
 *   at   — exactly at the cap, no headroom (limit 0 with 0 used counts as `at`)
 *   warn — 80%+ of the cap
 *   ok   — comfortable
 * `at`/`over` are what the UI highlights with an upgrade CTA.
 */
export function meterLevel(current: number, limit: number): MeterLevel {
  if (limit <= 0) return current > 0 ? "over" : "at";
  if (current > limit) return "over";
  if (current >= limit) return "at";
  if (current >= limit * 0.8) return "warn";
  return "ok";
}

/** true when the resource is at or past its cap (drives the upgrade CTA). */
export function isAtOrOverLimit(current: number, limit: number): boolean {
  const level = meterLevel(current, limit);
  return level === "at" || level === "over";
}

/** Fill % for a meter bar, clamped 0–100 (a 0 limit reads as a full/capped bar). */
export function meterPercent(current: number, limit: number): number {
  if (limit <= 0) return 100;
  return Math.min(100, Math.max(0, Math.round((current / limit) * 100)));
}

export interface TrialInfo {
  isTrial: boolean;
  /** Whole days until the period ends (negative = already past), or null. */
  daysLeft: number | null;
  /** Trial ending within `soonDays` (or already ended) — drives the banner. */
  endingSoon: boolean;
}

/**
 * Trial-ending state for the banner. A tenant is "trialing" by plan or by
 * subscription status; the banner turns on inside `soonDays` of the period end.
 */
export function trialInfo(
  status: Pick<CurrentPlanStatus, "plan" | "subscriptionStatus" | "planPeriodEnd">,
  now: Date = new Date(),
  soonDays = 3,
): TrialInfo {
  const isTrial =
    status.plan === "trial" || status.subscriptionStatus === "trialing";
  if (!status.planPeriodEnd) return { isTrial, daysLeft: null, endingSoon: false };
  const end = new Date(status.planPeriodEnd).getTime();
  const daysLeft = Math.ceil((end - now.getTime()) / 86_400_000);
  return { isTrial, daysLeft, endingSoon: isTrial && daysLeft <= soonDays };
}

export type AllowanceLevel = "ok" | "low";

/**
 * Low-allowance policy for the plan banner: the balance still has some credits
 * but has dropped below 10% of the plan's monthly allowance. A zero/empty
 * balance is left to the persistent LowCreditBanner (§5.5), and a 0-allowance
 * plan (trial without an allowance) never triggers this.
 */
export function allowanceLevel(balance: number, monthlyAllowance: number): AllowanceLevel {
  if (monthlyAllowance <= 0) return "ok";
  if (balance > 0 && balance < monthlyAllowance * 0.1) return "low";
  return "ok";
}

// --- formatting -----------------------------------------------------------

/** Monthly plan price for display: "Free" for 0, else the currency amount ("$29.00"). */
export function formatPlanPrice(
  plan: Pick<SerializablePlan, "priceCents" | "currency">,
): string {
  if (plan.priceCents <= 0) return "Free";
  const currency = plan.currency.toUpperCase();
  try {
    const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const minorPerMajor = 10 ** (fmt.resolvedOptions().maximumFractionDigits ?? 2);
    return fmt.format(plan.priceCents / minorPerMajor);
  } catch {
    return `${(plan.priceCents / 100).toFixed(2)} ${currency}`;
  }
}

// --- labels ---------------------------------------------------------------

export const LIMIT_LABELS: Record<PlanLimitKey, string> = {
  maxChannels: "Channels",
  maxCatalogConnections: "Store connections",
  maxProducts: "Products",
  maxTeamSeats: "Team seats",
};

export const CHANNEL_LABELS: Record<string, string> = {
  widget: "Web widget",
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  messenger: "Messenger",
  instagram: "Instagram",
};

export const INTEGRATION_LABELS: Record<string, string> = {
  woocommerce: "WooCommerce",
  shopify: "Shopify",
  cscart: "CS-Cart",
};

export const FEATURE_LABELS: Record<string, string> = {
  playground: "Playground",
  inbox: "Team inbox",
};

export interface StatusMeta {
  label: string;
  tone: "success" | "warning" | "destructive" | "secondary";
}

const STATUS_META: Record<string, StatusMeta> = {
  active: { label: "Active", tone: "success" },
  trialing: { label: "Trial", tone: "secondary" },
  past_due: { label: "Past due", tone: "warning" },
  canceled: { label: "Canceled", tone: "destructive" },
};

/** Display label + badge tone for a subscription status (unknown → passthrough). */
export function subscriptionStatusMeta(status: string): StatusMeta {
  return STATUS_META[status] ?? { label: status, tone: "secondary" };
}

/** A friendly label for any feature/channel/integration/limit key. */
export function featureLabel(key: string): string {
  return CHANNEL_LABELS[key] ?? INTEGRATION_LABELS[key] ?? FEATURE_LABELS[key] ?? key;
}
