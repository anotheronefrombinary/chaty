/**
 * @chaty/core billing (SPEC §5). Rides the @chaty/core root barrel (the
 * package.json `exports` map is frozen — same pattern as ./facts, ./notify).
 *
 * SDK-agnostic on purpose: the Stripe Node SDK lives in apps/web (where webhook
 * signatures are verified and Checkout sessions are created). This layer owns
 * the money: credit packs, the idempotent ledger grant, the LiteLLM budget
 * ratchet, usage analytics, webhook idempotency, and Stripe-event settlement
 * over a plain structural event shape.
 */
export {
  CREDIT_PACKS,
  CREDIT_PACK_IDS,
  packIdSchema,
  getCreditPack,
  type CreditPack,
} from "./packs";

export { BillingNotConfigured, isBillingNotConfigured } from "./errors";

export {
  MODEL_PRICES,
  DEFAULT_PRICED_MODEL,
  priceForModel,
  estimateReplyCostUsd,
  type ModelPrice,
  type ReplyUsage,
} from "./pricing";

export {
  grantCredits,
  grantAdjustment,
  type GrantReason,
  type GrantInput,
  type GrantResult,
  type AdjustmentInput,
} from "./credits";

export {
  updateTenantBudget,
  computeMaxBudget,
  p95CostPerReply,
  DEFAULT_P95_COST_USD,
  MIN_P95_COST_USD,
  P95_MIN_SAMPLES,
  BUDGET_HEADROOM_MULTIPLIER,
  MIN_BUDGET_HEADROOM_USD,
  type ComputeMaxBudgetInput,
  type UpdateBudgetOptions,
  type UpdateBudgetResult,
} from "./budget";

export {
  getUsage,
  recordUsageRollup,
  type UsageSummary,
  type DayReplies,
  type TopQuestion,
  type DailyRollup,
} from "./usage";

export {
  LOW_CREDIT_THRESHOLD_RATIO,
  getLowCreditBaseline,
  lowCreditThreshold,
  lowCreditThresholdCrossed,
  crossedLowCreditThreshold,
} from "./alerts";

export {
  CREDIT_EXPIRY_WINDOW_MONTHS,
  expiryPeriod,
  monthsBefore,
  computeFifoExpiry,
  expireCreditsForTenant,
  expireCreditsDue,
  type FifoLedgerRow,
  type FifoExpiryComputation,
  type ExpireCreditsResult,
  type ExpireCreditsDueResult,
} from "./expiry";

export {
  previousUtcDay,
  ancillaryCostRatio,
  reconcileTenantDaily,
  type ReconcileSource,
  type TenantDailyReconRow,
  type ReconcileTenantDailyOptions,
  type ReconcileTenantDailyResult,
} from "./reconcile";

export {
  SPEND_ANOMALY_MULTIPLIER,
  detectSpendAnomalies,
  spendAnomalyMessage,
  pushSpendAnomalies,
  type SpendAnomaly,
  type DetectAnomaliesOptions,
  type PushAnomaliesOptions,
  type PushAnomaliesResult,
} from "./anomaly";

export {
  purchaseFromStripeEvent,
  settleStripePurchase,
  type StripeEventInput,
  type StripePurchase,
  type SettleResult,
} from "./purchase";

export {
  claimWebhookEvent,
  markWebhookProcessed,
  getWebhookEvent,
  handleStripeEvent,
  processStripeWebhookJob,
  type WebhookClaim,
  type StoredWebhookEvent,
  type StripeWebhookResult,
  type ProcessStripeJobResult,
} from "./webhook";
