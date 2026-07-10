/**
 * Client-side contract for the billing + usage dashboard (SPEC §5 / §15.2).
 * This is the ONLY module in apps/web that talks to the billing/usage/handoffs
 * admin endpoints. Prices live server-side (@chaty/core CREDIT_PACKS) — the
 * client fetches the catalog and never hardcodes money.
 *
 * Route shapes:
 *   GET  /api/admin/usage                        → UsageSummary
 *   GET  /api/admin/billing/packs                → { packs: CreditPack[] }
 *   GET  /api/admin/billing/ledger?page=&pageSize= → LedgerListResponse
 *   POST /api/admin/billing/checkout {packId}    → { url } | 503 billing_not_configured
 *   GET  /api/admin/handoffs?limit=              → { items: HandoffSummary[] }
 */
import { apiFetch, readApiError } from "./api";

// ---------------------------------------------------------------------------
// Serialized row types (JSON over the wire — timestamps are ISO strings).
// ---------------------------------------------------------------------------

export interface DayReplies {
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
  replies: number;
}

export interface TopQuestion {
  question: string;
  count: number;
}

export interface UsageSummary {
  balance: number;
  /** Exactly 30 entries, oldest→newest, zero-filled. */
  repliesByDay: DayReplies[];
  creditsPurchased: number;
  creditsUsed: number;
  topQuestions: TopQuestion[];
}

export interface CreditPack {
  id: string;
  credits: number;
  /** Price in the currency's MINOR unit (cents) — the Stripe unit_amount. */
  priceCents: number;
  /** ISO-4217, lowercase. */
  currency: string;
  label: string;
}

/** The ledger reasons the history table renders (SPEC §5.2). */
export type LedgerReason =
  | "purchase"
  | "ai_reply"
  | "adjustment"
  | "refund"
  | "expiry";

export interface LedgerEntry {
  id: number;
  delta: number;
  reason: string;
  ref: string | null;
  createdAt: string;
  /** Running balance immediately after this entry. */
  balanceAfter: number;
}

export interface LedgerListParams {
  page: number;
  pageSize: number;
}

export interface LedgerListResponse {
  items: LedgerEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface HandoffSummary {
  id: string;
  conversationId: string;
  reason: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  notified: boolean;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Fetchers
// ---------------------------------------------------------------------------

export function getUsage(): Promise<UsageSummary> {
  return apiFetch<UsageSummary>("/api/admin/usage");
}

export async function listCreditPacks(): Promise<CreditPack[]> {
  const res = await apiFetch<{ packs: CreditPack[] }>("/api/admin/billing/packs");
  return res.packs;
}

export function listLedger(params: LedgerListParams): Promise<LedgerListResponse> {
  const search = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  return apiFetch<LedgerListResponse>(`/api/admin/billing/ledger?${search}`);
}

export async function listRecentHandoffs(limit = 5): Promise<HandoffSummary[]> {
  const res = await apiFetch<{ items: HandoffSummary[] }>(
    `/api/admin/handoffs?limit=${limit}`,
  );
  return res.items;
}

/**
 * Checkout outcome, kept as a value (not a thrown error) so the caller can
 * branch on it: a real Stripe URL to redirect to, or the key-gated
 * `billing_not_configured` (STRIPE_SECRET_KEY empty on this box → 503). The
 * redirect side effect lives in the component; this stays a pure fetch wrapper
 * so it is testable without a DOM. Any OTHER failure throws an ApiError.
 */
export type CheckoutOutcome =
  | { status: "redirect"; url: string }
  | { status: "not_configured"; message: string };

export async function startCheckout(packId: string): Promise<CheckoutOutcome> {
  const response = await fetch("/api/admin/billing/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ packId }),
  });

  if (response.status === 503) {
    let message = "Billing is not configured yet.";
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string" && body.message.trim() !== "") {
        message = body.message;
      }
    } catch {
      // keep the default message
    }
    return { status: "not_configured", message };
  }

  if (!response.ok) throw await readApiError(response);

  const body = (await response.json()) as { url?: unknown };
  if (typeof body.url !== "string" || body.url === "") {
    throw new Error("Checkout did not return a redirect URL.");
  }
  return { status: "redirect", url: body.url };
}

// ---------------------------------------------------------------------------
// Pure display / policy helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Low-credit policy for the persistent banner + owner alerts (SPEC §5.5). */
export type CreditLevel = "ok" | "low" | "empty";

/**
 * SPEC §5.5 "10% remaining". Credits are prepaid (no monthly allowance), so the
 * denominator is lifetime credits purchased — the banner turns on once the
 * balance drops below 10% of everything ever bought, and hard-empty at 0.
 */
export function creditBalanceLevel(input: {
  balance: number;
  creditsPurchased: number;
}): CreditLevel {
  if (input.balance <= 0) return "empty";
  if (input.creditsPurchased > 0 && input.balance < input.creditsPurchased * 0.1) {
    return "low";
  }
  return "ok";
}

export type BadgeTone = "success" | "secondary" | "warning" | "destructive";

interface ReasonMeta {
  label: string;
  tone: BadgeTone;
}

const REASON_META: Record<LedgerReason, ReasonMeta> = {
  purchase: { label: "Purchase", tone: "success" },
  ai_reply: { label: "AI reply", tone: "secondary" },
  adjustment: { label: "Adjustment", tone: "secondary" },
  refund: { label: "Refund", tone: "success" },
  expiry: { label: "Expiry", tone: "warning" },
};

/** Display label + badge tone for a ledger reason (unknown reasons pass through). */
export function ledgerReasonMeta(reason: string): ReasonMeta {
  return REASON_META[reason as LedgerReason] ?? { label: reason, tone: "secondary" };
}

/** Grouped kind of a ledger entry, for the summary framing. */
export function ledgerEntryKind(reason: string): "credit" | "debit" {
  return reason === "ai_reply" || reason === "expiry" ? "debit" : "credit";
}

/** "1234" → "1,234" (locale grouping; never used for money arithmetic). */
export function formatCredits(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}

/** Signed credit delta, e.g. +500 / −1 (real minus sign for display). */
export function formatCreditDelta(delta: number): string {
  const sign = delta > 0 ? "+" : delta < 0 ? "−" : "";
  return `${sign}${formatCredits(Math.abs(delta))}`;
}

/**
 * Pack price for display. priceCents is a Stripe minor-unit integer; format via
 * the currency's real fraction digits (e.g. 1000 usd → "$10.00"). Pure display.
 */
export function formatPackPrice(pack: Pick<CreditPack, "priceCents" | "currency">): string {
  const currency = pack.currency.toUpperCase();
  try {
    const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency });
    const minorPerMajor = 10 ** (fmt.resolvedOptions().maximumFractionDigits ?? 2);
    return fmt.format(pack.priceCents / minorPerMajor);
  } catch {
    // Unknown currency code — fall back to cents/100 with the raw code.
    return `${(pack.priceCents / 100).toFixed(2)} ${currency}`;
  }
}

/** Per-credit unit price label for a pack, e.g. "$0.020 / credit". */
export function formatPerCreditPrice(pack: CreditPack): string {
  const currency = pack.currency.toUpperCase();
  const perCredit = pack.priceCents / 100 / pack.credits;
  try {
    return `${new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 3,
      maximumFractionDigits: 3,
    }).format(perCredit)} / credit`;
  } catch {
    return `${perCredit.toFixed(3)} ${currency} / credit`;
  }
}
