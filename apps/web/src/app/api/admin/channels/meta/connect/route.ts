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
import { planBlockResponse, requireWithinLimit } from "@/lib/entitlements";
import { createLogger, LOG_SOURCE } from "@/lib/log";
import { persistMetaConnect } from "./_lib";
import { withRouteErrors } from "../../http";

const log = createLogger(LOG_SOURCE.channelMeta);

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
      // CRITICAL fix: the pre-check above only asks "room for ONE more?" — it
      // cannot see that completion may fan ONE granted Page out into TWO rows
      // (messenger + linked instagram). persistMetaConnect re-checks
      // `maxChannels` against the REAL row count before persisting anything
      // and returns this block when the fan-out would exceed the cap; render
      // it with the exact same 402 shape every other quota gate uses (nothing
      // was written — the whole batch is rejected, never truncated).
      if (result.block) {
        return planBlockResponse(result.block);
      }
      // IMPORTANT fix: never forward the raw completion error text into the
      // client-facing body — it may originate from Meta's Graph API or a
      // network-layer exception (which can echo a URL, and
      // exchangeCode/getLongLivedToken put client_secret/code in that URL by
      // Graph's own design). Only a FIXED, closed-set reason code crosses the
      // trust boundary to the client; the actual detail (already narrowed by
      // persistMetaConnect to a MetaGraphError message or "connect_failed")
      // is logged server-side only — mirrors guard.ts's opaque-code-to-client/
      // detail-to-server-log convention.
      const status = USER_FIXABLE.has(result.error) ? 400 : 502;
      log.warn("meta_connect_failed", { status, reason: result.error });
      return NextResponse.json(
        {
          error: status === 400 ? "invalid_signup_code" : "meta_connect_failed",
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
