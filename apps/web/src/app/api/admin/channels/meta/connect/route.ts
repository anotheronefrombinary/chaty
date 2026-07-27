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
 * Thin per CLAUDE.md: requireTenant() → plan FEATURE gate (up front) →
 * @chaty/core completion (injected HttpMetaGraphClient, via persistMetaConnect)
 * → JSON.
 *
 * Whole-branch review fix (Critical — missing plan FEATURE gate): this route
 * used to call ONLY requireWithinLimit (a LIMIT gate — "is there room for one
 * more channel?"). It never checked whether the tenant's PLAN includes the
 * platform at all — plan config (packages/core/src/plans/config.ts): trial =
 * [widget, telegram], starter = +whatsapp, pro = all — so a starter tenant
 * could connect Messenger/Instagram (pro-only), and a trial tenant could
 * connect WhatsApp (starter+). Fixed below with requirePlan(channelFeature(
 * ...)), the SAME helper/shape the sibling POST /api/admin/channels:51 uses.
 * (A prior version of this comment claimed "the plan's channel feature gate
 * still holds" — that was false; no such gate existed on this route. This
 * paragraph replaces that claim.)
 *
 * The `maxChannels` QUOTA gate is deliberately NOT checked here at all
 * anymore — persistMetaConnect (./_lib.ts) owns it end-to-end, because only
 * it knows: (a) the REAL Page list for Messenger/IG (only known after a
 * read-only Graph round trip inside completion), (b) which of those
 * Pages/numbers are a token-rotation of an ALREADY-connected endpoint (must
 * always be allowed, even exactly at cap — the advertised Reconnect flow),
 * and (c) how to reject BEFORE mutating anything on Meta's side. A
 * route-level pre-check here would either duplicate that logic or (as
 * before) wrongly block a legitimate reconnect purely because the tenant is
 * at cap. Instagram is gated the same "can't know up front" way — per row,
 * inside persistMetaConnect — for the same reason.
 */
import { channelFeature, HttpMetaGraphClient } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { planBlockResponse, requirePlan } from "@/lib/entitlements";
import { createLogger, LOG_SOURCE } from "@/lib/log";
import { persistMetaConnect } from "./_lib";
import { withRouteErrors } from "../../http";

const log = createLogger(LOG_SOURCE.channelMeta);

/**
 * Meta Graph error CODE (not message text) a tenant can fix by re-running
 * signup — a stale/already-consumed/malformed `code` — Graph's
 * /oauth/access_token returns error code 100 ("Invalid parameter") for a bad
 * `code`. Verify vs Graph {version} at build (mirrors meta-graph.ts's own
 * "verify at build" posture for other exact wire values). Everything else —
 * any other numeric code, or a MetaGraphError/exception with no code at all
 * (a genuine Graph/transport failure) — is NOT user-fixable → 502.
 *
 * Whole-branch review fix (Minor — "USER_FIXABLE can never match"): the
 * previous version compared `result.error` (a MetaGraphError#message or the
 * fixed "connect_failed") against a Set of placeholder strings
 * ("invalid_code"/"code_expired"/"invalid_input") that a real Graph error
 * message never actually equals — so it could never match, and every real
 * failure surfaced as a 502. persistMetaConnect now threads the
 * MetaGraphError's numeric `code`/`subcode` through instead (still no raw
 * text), so fixability is decided from that.
 */
const USER_FIXABLE_META_CODE = 100;

/** The request's platformGroup ("meta" | "whatsapp"), or null — mirrors the sibling route's channelPlatformOf. */
function platformGroupOf(raw: unknown): "meta" | "whatsapp" | null {
  const g = (raw as { platformGroup?: unknown } | null)?.platformGroup;
  return g === "meta" || g === "whatsapp" ? g : null;
}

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

    // Critical fix: the plan FEATURE gate, up front — same helper/shape as
    // the sibling POST /api/admin/channels:51 (requirePlan throws a ready
    // 403 NextResponse; withRouteErrors returns it as-is). "meta" covers
    // Messenger AND Instagram from one signup — Instagram is gated
    // separately, PER ROW, inside persistMetaConnect (see its module doc):
    // whether a signup even produces an instagram row isn't known until
    // completion resolves which Pages have a linked IG account.
    const platformGroup = platformGroupOf(raw);
    if (platformGroup === "whatsapp") {
      await requirePlan(tenant.id, channelFeature("whatsapp"));
    } else if (platformGroup === "meta") {
      await requirePlan(tenant.id, channelFeature("messenger"));
    }
    // (An unrecognized platformGroup falls through with no plan check —
    // metaConnectBodySchema.parse inside persistMetaConnect rejects it.)

    const result = await persistMetaConnect(tenant.id, raw, { client: metaGraphClient() });
    if (!result.ok) {
      // plan_limit — the maxChannels quota gate OR the per-row instagram
      // feature gate inside persistMetaConnect (see its module doc #1/#3).
      // Same 402/403 shape every other plan gate uses (planBlockResponse
      // reads block.status). Nothing was written either way.
      if (result.block) {
        return planBlockResponse(result.block);
      }
      // Issue #2's per-request Page cap (a request-shape rejection, not a
      // Graph/quota failure) — distinct fixed code, 400 (the tenant can fix
      // this by reconnecting with fewer Pages granted).
      if (result.error === "too_many_pages") {
        log.warn("meta_connect_too_many_pages", { status: 400 });
        return NextResponse.json(
          {
            error: "too_many_pages",
            message:
              "Too many Pages were granted in one signup. Reconnect and select fewer Pages, or contact support.",
          },
          { status: 400 },
        );
      }
      // IMPORTANT: never forward the raw completion error text into the
      // client-facing body — it may originate from Meta's Graph API or a
      // network-layer exception (which can echo a URL, and
      // exchangeCode/getLongLivedToken put client_secret/code in that URL by
      // Graph's own design). Only a FIXED, closed-set reason code crosses
      // the trust boundary to the client; the actual detail (already
      // narrowed by persistMetaConnect to a MetaGraphError message or
      // "connect_failed") is logged server-side only — mirrors guard.ts's
      // opaque-code-to-client/detail-to-server-log convention.
      const fixable = result.code === USER_FIXABLE_META_CODE;
      const status = fixable ? 400 : 502;
      log.warn("meta_connect_failed", {
        status,
        reason: result.error,
        ...(result.code !== undefined ? { code: result.code } : {}),
        ...(result.subcode !== undefined ? { subcode: result.subcode } : {}),
      });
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
