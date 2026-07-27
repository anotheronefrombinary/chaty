/**
 * Server-side service for POST /api/admin/channels/meta/connect (SP1 —
 * Embedded Signup completion, design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4/§6,
 * SHARED CONTRACT v2 C4/C5/C7/C11).
 * Not a route file — holds the tenant-scoped logic route.ts rides over, and is
 * the unit under test in meta-connect-route.test.ts (so it must NOT import the
 * `@/lib/guard` / `@/lib/entitlements` path aliases the vitest runner doesn't
 * resolve — same posture as the sibling `../../_lib.ts`).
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
 */
import type { ChannelPlatform, ConnectedEndpoint, MetaGraphClient } from "@chaty/core";
import { completeMetaConnect, completeWhatsAppConnect, upsertChannelConnection } from "@chaty/core";
import { z } from "zod";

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
      /** the completion function's thrown Error#message — a short, secret-free code */
      error: string;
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
    return { ok: false, error: err instanceof Error ? err.message : "graph_error" };
  }

  const connections: PersistedMetaConnection[] = [];
  for (const row of rows) {
    // C5: upsertChannelConnection returns the bare id string — never `{id}`.
    const id = await upsertChannelConnection(tenantId, row);
    connections.push({ id, platform: row.platform, externalRef: row.externalRef, status: row.status });
  }
  return { ok: true, connections };
}
