/**
 * POST /api/admin/integrations/telegram/link — mint a one-time member-linking
 * deep link (SPEC §11.3). Binds the CURRENT session member's Telegram account on
 * `/start <nonce>`; the nonce is single-use with a short expiry. Returns
 * { nonce, deepLink, expiresAt } — deepLink is null until TELEGRAM_BOT_USERNAME
 * is configured (the UI then shows the nonce + bot handle instead).
 */
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { mintTelegramLinkNonce } from "../../_lib";
import { withRouteErrors } from "../../http";

export async function POST(): Promise<Response> {
  return withRouteErrors(async () => {
    const { user, tenant } = await requireTenant();
    const result = await mintTelegramLinkNonce(tenant.id, user.id);
    return NextResponse.json(result, { status: 201 });
  });
}
