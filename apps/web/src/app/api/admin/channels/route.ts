/**
 * GET  /api/admin/channels — list this tenant's customer-channel connections
 *      (SPEC §11.1 / §15.2). Credentials are NEVER returned — only the public
 *      handle (external_ref) and status.
 * POST /api/admin/channels — connect a channel (discriminated by `platform`):
 *      telegram (paste bot token → live getMe + setWebhook, LIVE) or
 *      whatsapp/messenger/instagram (store credentials ENCRYPTED, `pending_review`
 *      — DORMANT until Meta App Review).
 *
 * Thin per CLAUDE.md: requireTenant() → withTenant service → JSON.
 */
import { channelFeature, countChannels, type PlanChannel } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { requirePlan, requireWithinLimit } from "@/lib/entitlements";
import { connectChannel, listChannelConnections } from "./_lib";
import { withRouteErrors } from "./http";

/** The four connectable channel platforms (widget is always-on, never posted here). */
const CONNECTABLE_CHANNELS = ["telegram", "whatsapp", "messenger", "instagram"] as const;

/** The request's channel platform if it is one we gate on, else null (let zod reject). */
function channelPlatformOf(raw: unknown): PlanChannel | null {
  const p = (raw as { platform?: unknown } | null)?.platform;
  return typeof p === "string" && (CONNECTABLE_CHANNELS as readonly string[]).includes(p)
    ? (p as PlanChannel)
    : null;
}

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const items = await listChannelConnections(tenant.id);
    return NextResponse.json({ items });
  });
}

/** Live-call connect failures the tenant can fix by re-pasting a token → 400. */
const USER_FIXABLE = new Set(["invalid_token_format", "unauthorized", "bot_username_missing"]);

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    // §11.5 entitlement gate (server-side, unbypassable). Does the plan include
    // this channel, and is there room under maxChannels? A reconnect of an
    // existing channel at exactly the cap is the one edge that falls through the
    // count gate (disconnect-then-reconnect works); the feature gate still holds.
    const platform = channelPlatformOf(raw);
    if (platform) {
      await requirePlan(tenant.id, channelFeature(platform));
      await requireWithinLimit(tenant.id, "maxChannels", countChannels);
    }
    const result = await connectChannel(tenant.id, raw);
    if (!result.ok) {
      const status = USER_FIXABLE.has(result.error) ? 400 : 502;
      return NextResponse.json(
        {
          error: result.error,
          message:
            result.detail ??
            (status === 400
              ? "Could not connect — check the credentials and try again."
              : "The platform rejected the connection. Try again shortly."),
        },
        { status },
      );
    }
    return NextResponse.json(result.connection, { status: 201 });
  });
}
