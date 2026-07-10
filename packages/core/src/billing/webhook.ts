/**
 * Webhook idempotency + Stripe event dispatch (SPEC §14.5 + §5.2).
 *
 * `webhook_events` is a platform-GLOBAL table (no tenant_id, no RLS — §3), so
 * these ops run on the RLS-bound app pool WITHOUT a GUC (a legitimate non-tenant
 * use of getAppDb, per @chaty/db's contract). Idempotency is the (provider,
 * event_id) primary key: a retried delivery inserts nothing.
 *
 * INSERT-FIRST, PROCESS, THEN MARK. `processed_at` stays NULL until the side
 * effects commit. A crash between "seen" and "granted" leaves it NULL, so a
 * Stripe retry re-drives the (independently idempotent, via ledger_purchase_ref)
 * grant instead of dropping a paid event — the exact failure §14.5 warns about.
 * Only a row whose processing FINISHED (processed_at set) short-circuits as a
 * duplicate.
 */
import { getAppDb, webhookEvents } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import {
  purchaseFromStripeEvent,
  settleStripePurchase,
  type StripeEventInput,
} from "./purchase";
import type { UpdateBudgetOptions } from "./budget";
import type { GrantResult } from "./credits";

const STRIPE = "stripe";

export type WebhookClaim =
  /** just inserted — this delivery owns processing */
  | "fresh"
  /** row existed but processing never finished — safe to re-drive (idempotent) */
  | "retry"
  /** already fully processed — short-circuit */
  | "duplicate";

/** Structured warn — never logs payload bodies (may hold PII). */
function warn(event: string, fields: Record<string, unknown>): void {
  // eslint-disable-next-line no-console
  console.warn(JSON.stringify({ level: "warn", source: "billing.webhook", event, ...fields }));
}

/**
 * Insert-first idempotency claim. Stores the verified `payload` on first sight
 * so the worker can re-process by id. Returns whether this caller should process
 * the event ("fresh"/"retry") or skip it ("duplicate").
 */
export async function claimWebhookEvent(
  provider: string,
  eventId: string,
  payload: unknown,
): Promise<WebhookClaim> {
  const db = getAppDb();
  const { and, eq } = drizzleOperators();
  const inserted = await db
    .insert(webhookEvents)
    .values({ provider, eventId, payload })
    .onConflictDoNothing()
    .returning({ provider: webhookEvents.provider });
  if (inserted.length > 0) return "fresh";

  const existing = await db
    .select({ processedAt: webhookEvents.processedAt })
    .from(webhookEvents)
    .where(and(eq(webhookEvents.provider, provider), eq(webhookEvents.eventId, eventId)))
    .limit(1);
  return existing[0]?.processedAt ? "duplicate" : "retry";
}

/** Stamp processed_at now that the side effects have committed. */
export async function markWebhookProcessed(provider: string, eventId: string): Promise<void> {
  const db = getAppDb();
  const { and, eq } = drizzleOperators();
  await db
    .update(webhookEvents)
    .set({ processedAt: new Date() })
    .where(and(eq(webhookEvents.provider, provider), eq(webhookEvents.eventId, eventId)));
}

export interface StoredWebhookEvent {
  payload: unknown;
  processedAt: Date | null;
}

/** Load a stored event (the worker reloads the body it will re-process). */
export async function getWebhookEvent(
  provider: string,
  eventId: string,
): Promise<StoredWebhookEvent | null> {
  const db = getAppDb();
  const { and, eq } = drizzleOperators();
  const rows = await db
    .select({ payload: webhookEvents.payload, processedAt: webhookEvents.processedAt })
    .from(webhookEvents)
    .where(and(eq(webhookEvents.provider, provider), eq(webhookEvents.eventId, eventId)))
    .limit(1);
  return rows[0] ?? null;
}

export interface StripeWebhookResult {
  /** true → already fully processed; no side effects ran this call. */
  deduped: boolean;
  /** true → this call actually granted credits (false on dedup/no-op). */
  credited: boolean;
  /** true → the event was a recognized, actioned type (a purchase). */
  handled: boolean;
  tenantId?: string;
  grant?: GrantResult;
}

/**
 * Dispatch a signature-VERIFIED Stripe event (the web route calls this after
 * constructEvent). Records it insert-first, and on a fresh/retry
 * checkout.session.completed grants credits (idempotent, commits before the
 * caller returns 200 — §5.2) and ratchets the budget (§5.4), then marks it
 * processed. Unknown event types are recorded and marked processed (a no-op we
 * won't be re-asked about).
 */
export async function handleStripeEvent(
  event: StripeEventInput,
  budgetOptions?: UpdateBudgetOptions,
): Promise<StripeWebhookResult> {
  const claim = await claimWebhookEvent(STRIPE, event.id, event);
  if (claim === "duplicate") {
    return { deduped: true, credited: false, handled: false };
  }

  const purchase = purchaseFromStripeEvent(event);
  let result: StripeWebhookResult = { deduped: false, credited: false, handled: false };
  if (purchase) {
    const { grant } = await settleStripePurchase(purchase, budgetOptions);
    result = {
      deduped: false,
      credited: grant.granted,
      handled: true,
      tenantId: purchase.tenantId,
      grant,
    };
  }

  await markWebhookProcessed(STRIPE, event.id);
  return result;
}

export interface ProcessStripeJobResult {
  found: boolean;
  alreadyProcessed: boolean;
  handled: boolean;
  tenantId?: string;
}

/**
 * Worker entry (SPEC §14.5): re-process a stored Stripe event by id — the
 * queue/retry/dead-letter path. Loads the verified payload from webhook_events
 * and runs the same idempotent settlement. Harmless if the web route already
 * settled it (ledger_purchase_ref dedupes; budget recompute is idempotent).
 */
export async function processStripeWebhookJob(eventId: string): Promise<ProcessStripeJobResult> {
  const row = await getWebhookEvent(STRIPE, eventId);
  if (!row) {
    warn("event_not_found", { event_id: eventId });
    return { found: false, alreadyProcessed: false, handled: false };
  }
  if (row.processedAt) {
    return { found: true, alreadyProcessed: true, handled: false };
  }

  const event = row.payload as StripeEventInput;
  const purchase = purchaseFromStripeEvent(event);
  let tenantId: string | undefined;
  if (purchase) {
    await settleStripePurchase(purchase);
    tenantId = purchase.tenantId;
  }
  await markWebhookProcessed(STRIPE, eventId);
  return { found: true, alreadyProcessed: false, handled: purchase !== null, ...(tenantId ? { tenantId } : {}) };
}
