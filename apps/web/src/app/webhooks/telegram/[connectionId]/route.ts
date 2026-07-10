/**
 * POST /webhooks/telegram/[connectionId]  (SPEC §11.1 — customer bots)
 *
 * Each tenant's OWN Telegram bot delivers here (setWebhook pointed the bot at
 * this per-connection path with a per-connection secret_token). The static
 * /webhooks/telegram/platform path is the ONE order-notification bot (§11.3) and
 * never collides with these dynamic connection ids.
 *
 * nodejs runtime: raw body (the secret verification reads it as delivered), pg
 * for the webhook_events idempotency insert + withTenant dispatch writes, and
 * node crypto for the constant-time secret compare.
 */
import { NextResponse } from "next/server";
import { handleCustomerTelegramWebhook } from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  ctx: { params: Promise<{ connectionId: string }> },
): Promise<Response> {
  const { connectionId } = await ctx.params;
  const rawBody = await request.text();
  const secretHeader = request.headers.get("x-telegram-bot-api-secret-token");
  const result = await handleCustomerTelegramWebhook(connectionId, rawBody, secretHeader);
  return NextResponse.json(result.body, { status: result.status });
}
