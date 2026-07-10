/**
 * POST /webhooks/stripe  (SPEC §5.2/§6/§14.5)
 *
 * Reads the RAW request body (await req.text() — Next 16 App Router gives it
 * verbatim, no bodyParser config needed) and the `stripe-signature` header, then
 * delegates to the verified-event processor. The credit grant commits before
 * this returns 200 (§5.2); insert-first idempotency + the ledger purchase-ref
 * make retries safe.
 *
 * nodejs runtime: raw body, Node crypto for signature verification, and pg for
 * the ledger/webhook_events writes.
 */
import { NextResponse } from "next/server";
import { getStripe } from "../../api/admin/billing/_lib";
import { processStripeWebhook } from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");
  const { status, body } = await processStripeWebhook(rawBody, signature, {
    stripe: getStripe(),
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  });
  return NextResponse.json(body, { status });
}
