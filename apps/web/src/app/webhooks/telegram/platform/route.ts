/**
 * POST /webhooks/telegram/platform  (SPEC §11.3 / §14.4)
 *
 * The ONE platform bot's webhook (set via setWebhook with a `secret_token`).
 * Per-tenant CUSTOMER bots (phase 3, §11.1) get their own /webhooks/telegram/
 * [connectionId] route — this static path is reserved for the shared
 * order-notification bot so the two never collide.
 *
 * nodejs runtime: raw body (secret verification reads the exact header), pg for
 * the webhook_events idempotency insert + withTenant writes, and node crypto.
 */
import { NextResponse } from "next/server";
import { resolveTelegramApi } from "@chaty/core";
import { resolveOrderSync } from "@/lib/orders/sync";
import { handleTelegramWebhook } from "../_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function adminBaseUrl(env = process.env): string {
  const raw = env.ADMIN_BASE_URL ?? env.BETTER_AUTH_URL ?? "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const secretHeader = request.headers.get("x-telegram-bot-api-secret-token");
  const result = await handleTelegramWebhook(rawBody, secretHeader, {
    telegram: resolveTelegramApi(),
    orderSync: resolveOrderSync(),
    adminBaseUrl: adminBaseUrl(),
  });
  return NextResponse.json(result.body, { status: result.status });
}
