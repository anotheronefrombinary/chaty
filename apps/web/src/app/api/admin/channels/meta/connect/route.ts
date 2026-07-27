/**
 * POST /api/admin/channels/meta/connect — SP1 per-tenant Meta/WhatsApp CONNECT
 * via Embedded Signup (design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4).
 * The client JS SDK (Login for Business / WhatsApp Embedded Signup) returns a
 * short-lived `code` (+ for WhatsApp, waba_id/phone_number_id); this route
 * exchanges it SERVER-SIDE (app secret never reaches the browser), subscribes
 * the app to each Page/WABA, and persists one encrypted channel_connections
 * row per messaging endpoint.
 *
 * Thin per CLAUDE.md: requireTenant() → entitlement gate → @chaty/core
 * completion (injected HttpMetaGraphClient) → persistMetaConnect → JSON.
 */
import { countChannels, HttpMetaGraphClient } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { requireWithinLimit } from "@/lib/entitlements";
import { persistMetaConnect } from "./_lib";
import { withRouteErrors } from "../../http";

/** A completion error the tenant can fix by retrying signup (bad/expired code) → 400. */
const USER_FIXABLE = new Set(["invalid_code", "code_expired", "invalid_input"]);

/** Built per-request (not module-level) so a missing env fails the request, not the boot. */
function metaGraphClient(): HttpMetaGraphClient {
  return new HttpMetaGraphClient({
    appId: process.env.META_APP_ID ?? "",
    appSecret: process.env.META_APP_SECRET ?? "",
    graphVersion: process.env.META_GRAPH_VERSION ?? "v21.0",
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    // Same 402 plan_limit convention as the sibling POST /api/admin/channels
    // (route.ts:52) — a single-slot gate before the (up to 2-row) Meta
    // completion write, using the SAME (now-fixed) countChannels counter so a
    // disabled/failed row never blocks a reconnect. A reconnect landing
    // exactly at the cap is the same accepted edge the sibling route
    // documents (falls through the count gate; the plan's channel feature
    // gate still holds).
    await requireWithinLimit(tenant.id, "maxChannels", countChannels);
    const result = await persistMetaConnect(tenant.id, raw, { client: metaGraphClient() });
    if (!result.ok) {
      const status = USER_FIXABLE.has(result.error) ? 400 : 502;
      return NextResponse.json(
        {
          error: result.error,
          message:
            status === 400
              ? "Could not connect — the signup code was invalid or expired. Try again."
              : "Meta rejected the connection. Try again shortly.",
        },
        { status },
      );
    }
    // C11: {items: [...]} — matches Task 9's connectMeta() client and the
    // sibling getChannels()/disconnectChannel envelope convention (NOT
    // {connections: [...]}).
    return NextResponse.json({ items: result.connections }, { status: 201 });
  });
}
