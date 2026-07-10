/**
 * Stripe webhook route logic (SPEC §5.2/§14.5). The Stripe SDK lives here, so
 * this is where constructEvent is exercised — with a LOCALLY-SIGNED test event
 * (generateTestHeaderString needs only the webhook secret, no live Stripe key).
 * Runs against the dev `chaty` DB with a throwaway tenant; cleans up its tenant
 * and webhook_events rows.
 */
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb, tenants, webhookEvents } from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import { processStripeWebhook } from "./_lib";

// A dummy secret key: constructEvent/generateTestHeaderString use the WEBHOOK
// secret for crypto, never this — so no real Stripe account is touched.
const stripe = new Stripe("sk_test_dummy_key_for_signing");
const WEBHOOK_SECRET = "whsec_test_secret_for_local_signing";

const db = getAppDb();
const createdTenantIds: string[] = [];
const createdEventIds: string[] = [];

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Webhook Route Test",
      slug: `web-webhook-${suffix}`,
      publicKey: `pk_test_web_webhook_${suffix}`,
      creditBalance: 0,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

function signedCheckoutEvent(tenantId: string): { payload: string; signature: string; eventId: string } {
  const eventId = `evt_${randomUUID()}`;
  createdEventIds.push(eventId);
  const event = {
    id: eventId,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id: `cs_${randomUUID()}`,
        object: "checkout.session",
        payment_status: "paid",
        status: "complete",
        metadata: { tenant_id: tenantId, pack_id: "starter", credits: "500" },
      },
    },
  };
  const payload = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { payload, signature, eventId };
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

describe("processStripeWebhook", () => {
  it("returns 503 when Stripe / the webhook secret is not configured", async () => {
    const res = await processStripeWebhook("{}", "sig", { stripe: null, webhookSecret: undefined });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("billing_not_configured");
  });

  it("returns 400 when the signature header is missing", async () => {
    const res = await processStripeWebhook("{}", null, { stripe, webhookSecret: WEBHOOK_SECRET });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("missing_signature");
  });

  it("returns 400 when the signature does not verify", async () => {
    const res = await processStripeWebhook(
      JSON.stringify({ id: "evt_x", type: "checkout.session.completed", data: { object: {} } }),
      "t=1,v1=deadbeef",
      { stripe, webhookSecret: WEBHOOK_SECRET },
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_signature");
  });

  it("verifies a locally-signed event, credits once, and dedupes a duplicate delivery", async () => {
    const tenantId = await makeTenant();
    const { payload, signature } = signedCheckoutEvent(tenantId);

    const first = await processStripeWebhook(payload, signature, { stripe, webhookSecret: WEBHOOK_SECRET });
    expect(first.status).toBe(200);
    expect(first.body.credited).toBe(true);
    expect(first.body.deduped).toBe(false);

    // Same signed delivery again — deduped, no second credit.
    const second = await processStripeWebhook(payload, signature, { stripe, webhookSecret: WEBHOOK_SECRET });
    expect(second.status).toBe(200);
    expect(second.body.deduped).toBe(true);
    expect(second.body.credited).toBe(false);

    const [t] = await db
      .select({ b: tenants.creditBalance })
      .from(tenants)
      .where(drizzleOperators().eq(tenants.id, tenantId));
    expect(t!.b).toBe(500); // pack 'starter' credited exactly once
  });
});
