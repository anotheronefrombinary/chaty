/**
 * Typed job payloads for every chaty queue (SPEC §14.5).
 *
 * Producers (web app routes, schedulers, other jobs) must send payloads that
 * satisfy these schemas, and every handler re-validates at the boundary with
 * zod before touching the payload — a malformed job fails loudly (and
 * eventually dead-letters) instead of silently corrupting tenant data.
 *
 * Payloads carry ids, never bodies: the webhook queue in particular reads the
 * event body from the `webhook_events` table (§14.5 transactional rule), so
 * nothing sensitive ever lives inside pg-boss job rows or these logs.
 */
import { z } from "zod";

/**
 * The job classes — one pg-boss queue per class. The first five are SPEC §14.5;
 * `allowance` is the SPEC §11.5 monthly plan-credit sweep (a scheduled billing
 * housekeeping lane, kept off the reconciliation/sync/ingest queues).
 */
export const QUEUES = {
  ingest: "ingest",
  sync: "sync",
  webhook: "webhook",
  analysis: "analysis",
  rollup: "rollup",
  allowance: "allowance",
  retention: "retention",
  faqSuggestion: "faq_suggestion",
  expiry: "expiry",
  tenantDaily: "tenant_daily",
  helpcenterHolding: "helpcenter_holding",
  catalogTranslate: "catalog_translate",
  channelTokenRefresh: "channel_token_refresh",
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/**
 * Shared dead-letter queue (SPEC §14.5: "Retries ×5 exponential, then a
 * dead-letter row plus alert"). Exhausted jobs from all five queues land
 * here with their original payload; a concurrency-1 worker turns each row
 * into a structured error-level alert log.
 */
export const DEAD_LETTER_QUEUE = "dead_letter";

/**
 * ingest — one job per document: fetch/crawl → chunk → embed → store
 * (SPEC §7.1; crawl+chunk+embed are ONE job per §14.5). Enqueued by
 * POST /api/admin/documents, the :id/refresh route, and the weekly re-crawl.
 * Per-tenant work: the implementation runs inside withTenant(tenantId) on
 * the RLS-bound app role — never the ops role (SPEC §3 item 3).
 *
 * Two shapes on one queue:
 *  - { tenantId, documentId } — ingest one document (the payload contract
 *    producers were written against — @chaty/core/queue sendJob mirrors it);
 *  - { trigger: "recrawl" }   — the weekly cron marker (SPEC §7.1 "URL
 *    documents re-crawl weekly"): fan out one per-document job for every
 *    synced url document across tenants (jobs/ingest.ts).
 */
export const ingestPayloadSchema = z.union([
  z.strictObject({
    tenantId: z.uuid(),
    documentId: z.uuid(),
  }),
  z.strictObject({
    trigger: z.literal("recrawl"),
  }),
]);
export type IngestPayload = z.output<typeof ingestPayloadSchema>;
export type IngestDocumentPayload = Extract<IngestPayload, { documentId: string }>;

/**
 * sync — SPEC §11.2 catalog sync. Two shapes on one queue (same idiom as
 * ingest/analysis):
 *  - { tenantId, connectionId, platform, trigger } — one full mark-and-sweep
 *    sync for ONE connection; enqueued by the nightly fan-out (trigger
 *    'nightly') and by the admin "Sync now" button (trigger 'manual'). The work
 *    runs inside withTenant(tenantId) via @chaty/core syncCatalog.
 *  - { trigger: "nightly-sweep" } — the scheduled discovery marker (jobs/
 *    sync.ts). Its handler reads every ACTIVE catalog_connection (cross-tenant,
 *    ids only — the §3 rollup-style exception) and fans out one per-connection
 *    job each.
 */
export const syncConnectionPayloadSchema = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  platform: z.enum(["woocommerce", "shopify", "cscart"]),
  trigger: z.enum(["nightly", "manual"]),
});
export const syncPayloadSchema = z.union([
  syncConnectionPayloadSchema,
  z.strictObject({ trigger: z.literal("nightly-sweep") }),
]);
export type SyncPayload = z.output<typeof syncPayloadSchema>;
export type SyncConnectionPayload = z.output<typeof syncConnectionPayloadSchema>;

/**
 * webhook — processing of a previously persisted provider event. Per SPEC
 * §14.5 the `webhook_events` row and this job are inserted in the SAME
 * transaction (pg-boss is plain Postgres) and the HTTP 200 returns only
 * after commit — so the payload carries only the identity of the row; the
 * handler loads the body from `webhook_events`, never from the job itself.
 */
export const webhookPayloadSchema = z.strictObject({
  provider: z.enum(["stripe", "telegram", "meta", "woocommerce", "shopify"]),
  eventId: z.string().min(1),
});
export type WebhookPayload = z.output<typeof webhookPayloadSchema>;

/**
 * analysis — idle-conversation analysis (SPEC §11.4): summarize + detect
 * intent/sentiment/products, stored on the conversation (platform cost, 0
 * credits — §5.4/§14.2).
 *
 * Two shapes on one queue (same idiom as ingest):
 *  - { tenantId, conversationId } — analyze one conversation; the handler runs
 *    withTenant(tenantId).
 *  - { trigger: "sweep" }         — the scheduled discovery marker (jobs/
 *    analysis.ts). Its handler finds conversations idle ~10 min with new
 *    messages since analyzed_at (cross-tenant, ids only — the §3 rollup-style
 *    exception) and fans out one per-conversation job each.
 */
export const analysisPayloadSchema = z.union([
  z.strictObject({
    tenantId: z.uuid(),
    conversationId: z.uuid(),
  }),
  z.strictObject({
    trigger: z.literal("sweep"),
  }),
]);
export type AnalysisPayload = z.output<typeof analysisPayloadSchema>;
export type AnalysisConversationPayload = Extract<AnalysisPayload, { conversationId: string }>;

/**
 * rollup — nightly cross-tenant credit reconciliation (SPEC §5.6).
 * `trigger` distinguishes the 03:00 UTC cron run from ad-hoc manual runs
 * (enqueueRollup); scheduled jobs may arrive with an empty payload, hence
 * the default.
 */
export const rollupPayloadSchema = z.strictObject({
  trigger: z.enum(["cron", "manual"]).default("cron"),
});
export type RollupPayload = z.output<typeof rollupPayloadSchema>;

/**
 * allowance — SPEC §11.5 monthly plan-credit allowance sweep. A single scheduled
 * marker; the handler calls @chaty/core grantAllowancesDue(), which discovers
 * eligible tenants (ids + plan only — the §3 rollup-style cross-tenant read) and
 * grants each its plan allowance for the current period inside its own
 * withTenant(). The tenants.allowance_granted_period marker makes it
 * exactly-once per calendar month, so a DAILY run never double-grants.
 * `trigger` distinguishes the scheduled run from an ad-hoc manual one; scheduled
 * jobs may arrive with an empty payload, hence the default.
 */
export const allowancePayloadSchema = z.strictObject({
  trigger: z.enum(["monthly-sweep", "manual"]).default("monthly-sweep"),
});
export type AllowancePayload = z.output<typeof allowancePayloadSchema>;

/**
 * retention — SPEC §14.6 nightly data-retention sweep. A single scheduled marker;
 * the handler calls @chaty/core runRetentionSweep(), which discovers every tenant
 * (ids + settings only — the §3 rollup-style cross-tenant read) and, inside each
 * tenant's own withTenant(), scrubs old orders' PII, hard-deletes conversations
 * past that tenant's settings.retention_days (default 365), and sweeps orphaned
 * end_users. Fully idempotent within a window, so a daily/nightly run is safe.
 * `trigger` distinguishes the scheduled run from an ad-hoc manual one; scheduled
 * jobs may arrive with an empty payload, hence the default.
 */
export const retentionPayloadSchema = z.strictObject({
  trigger: z.enum(["nightly-sweep", "manual"]).default("nightly-sweep"),
});
export type RetentionPayload = z.output<typeof retentionPayloadSchema>;

/**
 * faq_suggestion — SPEC §16.6 nightly FAQ-flywheel sweep. A single scheduled
 * marker; the handler calls @chaty/core draftFaqSuggestionsDue(), which discovers
 * recently-active tenants (ids only — the §3 rollup-style cross-tenant read) and,
 * inside each tenant's own withTenant(), clusters the knowledge-gap misses and
 * upserts one pending FAQ draft per cluster for the owner to approve. Idempotent
 * (upsert on the normalized question), so a nightly run only refreshes counts.
 * `trigger` distinguishes the scheduled run from an ad-hoc manual one; scheduled
 * jobs may arrive with an empty payload, hence the default.
 */
export const faqSuggestionPayloadSchema = z.strictObject({
  trigger: z.enum(["nightly", "manual"]).default("nightly"),
});
export type FaqSuggestionPayload = z.output<typeof faqSuggestionPayloadSchema>;

/**
 * expiry — SPEC §5.7 monthly 12-month FIFO credit-expiry sweep. A single
 * scheduled marker; the handler calls @chaty/core expireCreditsDue(), which
 * discovers tenants holding a positive balance (ids only — the §3 rollup-style
 * cross-tenant read) and, inside each tenant's own withTenant(), replays the
 * ordered ledger to write reason='expiry' rows for over-aged credits and
 * decrement the cached balance in the same transaction. Idempotent per calendar
 * month via the per-tenant 'expiry:YYYY-MM' ref, so a re-run is a clean no-op.
 * `trigger` distinguishes the scheduled run from an ad-hoc manual one; scheduled
 * jobs may arrive with an empty payload, hence the default.
 */
export const expiryPayloadSchema = z.strictObject({
  trigger: z.enum(["monthly", "manual"]).default("monthly"),
});
export type ExpiryPayload = z.output<typeof expiryPayloadSchema>;

/**
 * tenant_daily — SPEC §5.6/§14.7 nightly reconciliation leg-2 + tenant_daily
 * rollup writer. A single scheduled marker; the handler calls @chaty/core
 * reconcileTenantDaily() (cross-tenant BYPASSRLS): it reconciles summed
 * messages.cost_usd against per-tenant LiteLLM /spend/logs, records the
 * ancillary-cost ratio, and upserts the tenant_daily rollup with cost_usd
 * sourced from the reconciled true spend — then pushes any 5× spend anomalies
 * to the owner's Telegram. `trigger` distinguishes the scheduled run from an
 * ad-hoc manual one; scheduled jobs may arrive with an empty payload.
 */
export const tenantDailyPayloadSchema = z.strictObject({
  trigger: z.enum(["nightly", "manual"]).default("nightly"),
});
export type TenantDailyPayload = z.output<typeof tenantDailyPayloadSchema>;

/**
 * helpcenter_holding — SPEC §11.1/§11.4 delayed ask-a-human "holding" nudge. A
 * single scheduled marker (~every 60s); the handler runs runHelpcenterHoldingSweep()
 * (jobs/helpcenter-holding.ts). It discovers telegram_help_requests still pending
 * past the holding delay whose holding message hasn't fired (ids only — the §3
 * rollup-style cross-tenant BYPASSRLS read) and, per its tenant inside withTenant,
 * sends ONE "checking with my team" holding message to the customer via the tenant's
 * own bot, then stamps holding_sent_at so it fires at most once. Best-effort per
 * request; a request answered before the delay is excluded (status <> 'pending').
 * `trigger` distinguishes the scheduled run from an ad-hoc manual one; scheduled
 * jobs may arrive with an empty payload, hence the default.
 */
export const helpcenterHoldingPayloadSchema = z.strictObject({
  trigger: z.enum(["sweep", "manual"]).default("sweep"),
});
export type HelpcenterHoldingPayload = z.output<typeof helpcenterHoldingPayloadSchema>;

/**
 * catalog_translate — SPEC §5 catalog machine-translation. Two shapes on one
 * queue (same idiom as sync/ingest):
 *  - { tenantId, entityType, entityId } — refresh translations for ONE entity;
 *    enqueued best-effort post-commit by the catalog write paths (@chaty/core
 *    enqueueTranslateBestEffort). The work runs inside withTenant(tenantId) via
 *    @chaty/core translateEntityDue.
 *  - { trigger: "nightly-sweep" } — the 04:15 UTC scheduled marker (jobs/
 *    catalog-translate.ts). Its handler discovers tenants with configured
 *    locales (ids only — the §3 rollup-style exception) and, per tenant inside
 *    withTenant, re-translates every entity whose source drifted, then prunes
 *    orphan rows.
 */
export const catalogTranslateEntityPayloadSchema = z.strictObject({
  tenantId: z.uuid(),
  entityType: z.enum(["product", "category", "brand", "promotion"]),
  entityId: z.uuid(),
});
export const catalogTranslatePayloadSchema = z.union([
  catalogTranslateEntityPayloadSchema,
  z.strictObject({ trigger: z.literal("nightly-sweep") }),
]);
export type CatalogTranslatePayload = z.output<typeof catalogTranslatePayloadSchema>;
export type CatalogTranslateEntityPayload = z.output<typeof catalogTranslateEntityPayloadSchema>;

/**
 * channel_token_refresh — SP1 Connect design §10 daily token-refresh sweep. A
 * single scheduled marker; the handler calls @chaty/core refreshDueTokens()
 * with a real MetaGraphClient (built from META_APP_ID/META_APP_SECRET), which
 * discovers channel_connections rows whose expires_at falls within the next 7
 * days (cross-tenant, ids + expires_at only — the §3 rollup-style read) and,
 * inside each row's own withTenant(), mints and re-encrypts a fresh token or
 * flags a revoked one needs_reauth. No-ops cleanly when the Meta app
 * credentials are unset (dormant pre-launch, design doc §11). `trigger`
 * distinguishes the scheduled run from an ad-hoc manual one; scheduled jobs
 * may arrive with an empty payload, hence the default.
 */
export const channelTokenRefreshPayloadSchema = z.strictObject({
  trigger: z.enum(["nightly-sweep", "manual"]).default("nightly-sweep"),
});
export type ChannelTokenRefreshPayload = z.output<typeof channelTokenRefreshPayloadSchema>;
