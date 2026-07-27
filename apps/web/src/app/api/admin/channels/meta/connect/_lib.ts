/**
 * Server-side service for POST /api/admin/channels/meta/connect (SP1 —
 * Embedded Signup completion, design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4/§6,
 * SHARED CONTRACT v2 C4/C5/C7/C11).
 * Not a route file — holds the tenant-scoped logic route.ts rides over, and is
 * the unit under test in meta-connect-route.test.ts (so it must NOT import the
 * `@/lib/guard` / `@/lib/entitlements` path ALIASES — same posture as the
 * sibling `../../_lib.ts`; where this module needs `@/lib/entitlements`'s
 * `planBulkLimitBlock` it imports it by RELATIVE path instead, see below).
 *
 * What it owns: validating the client SDK's `{platformGroup, code, wabaId?,
 * phoneNumberId?}` body, dispatching to the injected-client @chaty/core
 * completion (completeMetaConnect for Messenger/IG, completeWhatsAppConnect
 * for WhatsApp — both PURE, no DB), and persisting every returned
 * ConnectedEndpoint via upsertChannelConnection (encrypted, withTenant,
 * atomic). Each ConnectedEndpoint ALREADY carries its own per-row `.status`
 * ("active" or "failed") decided by the completion function itself — C7's
 * "partial-subscribe → per-row status" (design §9) is implemented THERE (one
 * Page's subscribed_apps failure doesn't discard a sibling Page's success),
 * not re-derived here. This module just persists whatever status/credentials/
 * metadata each row already carries. A TOTAL completion failure (bad/expired
 * code, Graph rejects the exchange) throws before any endpoint identity is
 * known, so there is nothing to persist — it surfaces as `{ok:false}` for
 * route.ts to map to 400/502.
 *
 * Review fix (Critical — maxChannels quota bypass): route.ts's pre-check only
 * asks "is there room for ONE more?", but completion can fan ONE granted Page
 * out into TWO rows (messenger + a linked instagram, sharing the Page token —
 * see completeMetaConnect). A tenant sitting at (cap - 1) would pass the
 * pre-check and then have 2 rows land against a 1-room cap. This module is
 * where `rows.length` is first known, so it re-checks the SAME `maxChannels`
 * limit against the actual fan-out, AFTER completion resolves but BEFORE the
 * persist loop — the authoritative gate. Product decision: reject the WHOLE
 * batch (same `plan_limit` 402 shape every other quota gate uses) rather than
 * truncating to the first N rows. Truncating would silently drop e.g. the
 * Instagram row, leaving the tenant half-connected with no explanation and no
 * way to tell from the response that anything was dropped — rejecting is
 * honest (the tenant sees exactly why) and reversible (retry after upgrading,
 * nothing was written).
 *
 * Review fix (Important — raw Graph/network error text leaking to the
 * client): the completion catch below now narrows to trusting ONLY a
 * MetaGraphError's `.message` (module contract: "message/code/subcode never
 * contain a token", see ./meta-graph) — any other thrown value (e.g. a raw
 * fetch/network Error, which can echo a URL, and exchangeCode/
 * getLongLivedToken put client_secret/code in that URL by Graph's own design)
 * collapses to the fixed, secret-free reason "connect_failed". Mirrors the
 * trust-boundary fix already applied in meta-connect.ts's C7 per-Page failure
 * path and channels/_lib.ts's unsubscribeMetaFamily. route.ts additionally
 * never forwards this string verbatim into the client-facing JSON body
 * (belt-and-suspenders — see route.ts's own comment).
 */
import type { ChannelPlatform, ConnectedEndpoint, MetaGraphClient } from "@chaty/core";
import {
  completeMetaConnect,
  completeWhatsAppConnect,
  countChannels,
  MetaGraphError,
  upsertChannelConnection,
} from "@chaty/core";
import { z } from "zod";
// RELATIVE import (not the `@/lib/entitlements` alias) — mirrors this file's
// own posture (see the module-level docstring above) and the sibling
// channels/_lib.ts's relative import of ../../../../lib/log: this module is
// the direct unit-under-test in meta-connect-route.test.ts, so it stays off
// the `@/` path aliases regardless of whether the vitest resolver has since
// been taught to resolve them for other call sites.
import { planBulkLimitBlock, type PlanBlock } from "../../../../../../lib/entitlements";

const metaGroupSchema = z.object({
  platformGroup: z.literal("meta"),
  code: z.string().trim().min(1),
});
const whatsappGroupSchema = z.object({
  platformGroup: z.literal("whatsapp"),
  code: z.string().trim().min(1),
  wabaId: z.string().trim().min(1),
  phoneNumberId: z.string().trim().min(1),
});

export const metaConnectBodySchema = z.discriminatedUnion("platformGroup", [
  metaGroupSchema,
  whatsappGroupSchema,
]);
export type MetaConnectInput = z.infer<typeof metaConnectBodySchema>;

export interface MetaConnectDeps {
  /** Injected Graph client — tests pass a mock; the route passes HttpMetaGraphClient. */
  client: MetaGraphClient;
}

/** The client-safe DTO for one persisted endpoint row — NEVER the credentials. */
export interface PersistedMetaConnection {
  id: string;
  platform: ChannelPlatform;
  externalRef: string;
  status: string;
}

export type MetaConnectResult =
  | { ok: true; connections: PersistedMetaConnection[] }
  | {
      ok: false;
      /**
       * A short, secret-free reason code: either a MetaGraphError#message
       * (contractually secret-free, see ./meta-graph), the fixed fallback
       * "connect_failed" for any other thrown value, or the fixed code
       * "plan_limit" when `block` is set (the maxChannels fan-out gate).
       */
      error: string;
      /** Set only for the maxChannels fan-out gate (error === "plan_limit") — route.ts renders this via planBlockResponse, the same 402 shape every other quota gate uses. */
      block?: PlanBlock;
    };

/**
 * Validate + run Embedded-Signup completion + persist one encrypted
 * channel_connections row per returned ConnectedEndpoint. Pure w.r.t. HTTP
 * (no NextRequest/NextResponse) so it is directly unit-testable with a mock
 * MetaGraphClient.
 */
export async function persistMetaConnect(
  tenantId: string,
  raw: unknown,
  deps: MetaConnectDeps,
): Promise<MetaConnectResult> {
  const input = metaConnectBodySchema.parse(raw);

  let rows: ConnectedEndpoint[];
  try {
    rows =
      input.platformGroup === "meta"
        ? await completeMetaConnect(deps.client, { code: input.code, platformGroup: "meta" })
        : [
            await completeWhatsAppConnect(deps.client, {
              code: input.code,
              wabaId: input.wabaId,
              phoneNumberId: input.phoneNumberId,
            }),
          ];
  } catch (err) {
    // Trust boundary (Important fix, see module doc): only a MetaGraphError's
    // `.message` is contractually secret-free — anything else collapses to a
    // fixed, safe code rather than being echoed toward the client.
    return { ok: false, error: err instanceof MetaGraphError ? err.message : "connect_failed" };
  }

  // Critical fix (see module doc): route.ts's pre-check only asked "room for
  // ONE more?" before completion ran. Completion can return MORE than one row
  // per granted Page (messenger + linked instagram), so this is the
  // AUTHORITATIVE gate — checked against the REAL row count, before any row
  // is persisted. Blocks the whole batch (no partial write) rather than
  // truncating.
  const block = await planBulkLimitBlock(tenantId, "maxChannels", rows.length, countChannels);
  if (block) {
    return { ok: false, error: "plan_limit", block };
  }

  const connections: PersistedMetaConnection[] = [];
  for (const row of rows) {
    // C5: upsertChannelConnection returns the bare id string — never `{id}`.
    const id = await upsertChannelConnection(tenantId, row);
    connections.push({ id, platform: row.platform, externalRef: row.externalRef, status: row.status });
  }
  return { ok: true, connections };
}
