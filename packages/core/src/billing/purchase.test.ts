/**
 * DB-backed Stripe settlement + webhook idempotency (SPEC §5.2/§14.5), without
 * the Stripe SDK — over the structural StripeEventInput. Signature verification
 * (constructEvent) is covered in the apps/web webhook test where the SDK lives.
 */
import { closePools, getAppDb, tenants, webhookEvents } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { purchaseFromStripeEvent, type StripeEventInput } from "./purchase";
import { claimWebhookEvent, handleStripeEvent, processStripeWebhookJob } from "./webhook";

const db = getAppDb();
const createdTenantIds: string[] = [];
const createdEventIds: string[] = [];

async function makeTenant(creditBalance = 0): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Billing Purchase Test",
      slug: `bill-purchase-${suffix}`,
      publicKey: `pk_test_bill_purchase_${suffix}`,
      creditBalance,
      settings: { currency: "usd" }, // no litellm_key → budget update is a fast no-op
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

function checkoutEvent(opts: {
  tenantId: string;
  packId?: string;
  credits?: string;
  paymentStatus?: string;
  sessionId?: string;
  eventId?: string;
}): StripeEventInput {
  const eventId = opts.eventId ?? `evt_${randomUUID()}`;
  createdEventIds.push(eventId);
  return {
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: opts.sessionId ?? `cs_${randomUUID()}`,
        object: "checkout.session",
        payment_status: opts.paymentStatus ?? "paid",
        status: "complete",
        metadata: {
          tenant_id: opts.tenantId,
          ...(opts.packId ? { pack_id: opts.packId } : {}),
          ...(opts.credits ? { credits: opts.credits } : {}),
        },
      },
    },
  };
}

afterAll(async () => {
  const { inArray } = drizzleOperators();
  if (createdEventIds.length > 0) {
    await db.delete(webhookEvents).where(inArray(webhookEvents.eventId, createdEventIds));
  }
  if (createdTenantIds.length > 0) {
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("purchaseFromStripeEvent (server recomputes credits)", () => {
  it("derives credits from the pack id, ignoring a tampered credits field", () => {
    const tenantId = randomUUID();
    const p = purchaseFromStripeEvent(checkoutEvent({ tenantId, packId: "starter", credits: "999999" }));
    expect(p?.credits).toBe(500); // pack 'starter', NOT the client's 999999
    expect(p?.tenantId).toBe(tenantId);
  });

  it("falls back to the credits field only when the pack id is unknown", () => {
    const tenantId = randomUUID();
    const p = purchaseFromStripeEvent(checkoutEvent({ tenantId, packId: "mystery", credits: "750" }));
    expect(p?.credits).toBe(750);
  });

  it("returns null for an unpaid session, a bad tenant, or a non-checkout event", () => {
    expect(purchaseFromStripeEvent(checkoutEvent({ tenantId: randomUUID(), packId: "starter", paymentStatus: "unpaid" }))).toBeNull();
    expect(purchaseFromStripeEvent(checkoutEvent({ tenantId: "not-a-uuid", packId: "starter" }))).toBeNull();
    expect(
      purchaseFromStripeEvent({ id: "evt_x", type: "payment_intent.succeeded", data: { object: {} } }),
    ).toBeNull();
  });
});

describe("handleStripeEvent idempotency (§5.2/§14.5)", () => {
  it("credits once and dedupes a duplicate delivery of the same event", async () => {
    const tenantId = await makeTenant(0);
    const event = checkoutEvent({ tenantId, packId: "growth", credits: "1" });

    const first = await handleStripeEvent(event);
    expect(first.deduped).toBe(false);
    expect(first.handled).toBe(true);
    expect(first.credited).toBe(true);
    expect(first.grant?.applied).toBe(2000); // pack 'growth'
    expect(first.grant?.balance).toBe(2000);

    // Duplicate delivery of the SAME event id — fully deduped, no re-credit.
    const second = await handleStripeEvent(event);
    expect(second.deduped).toBe(true);
    expect(second.credited).toBe(false);

    const [t] = await db.select({ b: tenants.creditBalance }).from(tenants).where(
      drizzleOperators().eq(tenants.id, tenantId),
    );
    expect(t!.b).toBe(2000);
  });

  it("a retry with the SAME session id but a fresh event id still credits only once (ledger ref)", async () => {
    const tenantId = await makeTenant(0);
    const sessionId = `cs_${randomUUID()}`;
    const e1 = checkoutEvent({ tenantId, packId: "starter", sessionId });
    const e2 = checkoutEvent({ tenantId, packId: "starter", sessionId }); // different event id, same session

    const r1 = await handleStripeEvent(e1);
    const r2 = await handleStripeEvent(e2);
    expect(r1.credited).toBe(true);
    expect(r2.deduped).toBe(false); // new event id → not webhook-deduped …
    expect(r2.credited).toBe(false); // … but the ledger purchase-ref dedupes the grant
    const [t] = await db.select({ b: tenants.creditBalance }).from(tenants).where(
      drizzleOperators().eq(tenants.id, tenantId),
    );
    expect(t!.b).toBe(500); // credited exactly once
  });
});

describe("processStripeWebhookJob (worker retry path)", () => {
  it("processes a stored, unprocessed event and is a no-op the second time", async () => {
    const tenantId = await makeTenant(0);
    const event = checkoutEvent({ tenantId, packId: "starter" });
    // Simulate the route having recorded but NOT yet processed the event.
    const claim = await claimWebhookEvent("stripe", event.id, event);
    expect(claim).toBe("fresh");

    const run1 = await processStripeWebhookJob(event.id);
    expect(run1.found).toBe(true);
    expect(run1.handled).toBe(true);
    expect(run1.tenantId).toBe(tenantId);

    const run2 = await processStripeWebhookJob(event.id);
    expect(run2.alreadyProcessed).toBe(true);

    const [t] = await db.select({ b: tenants.creditBalance }).from(tenants).where(
      drizzleOperators().eq(tenants.id, tenantId),
    );
    expect(t!.b).toBe(500);
  });

  it("reports found:false for an unknown event id", async () => {
    const res = await processStripeWebhookJob(`evt_missing_${randomUUID()}`);
    expect(res.found).toBe(false);
  });
});
