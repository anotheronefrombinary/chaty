/**
 * Server-side service for POST /api/admin/channels/meta/connect (SP1 —
 * Embedded Signup completion, design doc
 * docs/superpowers/specs/2026-07-27-meta-whatsapp-sp1-connect-design.md §4/§6,
 * SHARED CONTRACT v2 C4/C5/C7/C11).
 * Not a route file — holds the tenant-scoped logic route.ts rides over, and is
 * the unit under test in meta-connect-route.test.ts (so it must NOT import the
 * `@/lib/guard` / `@/lib/entitlements` / `@/lib/log` path ALIASES — same
 * posture as the sibling `../../_lib.ts`; every `@/lib/*` dependency below is
 * imported by RELATIVE path instead, see below).
 *
 * What it owns: validating the client SDK's `{platformGroup, code, wabaId?,
 * phoneNumberId?}` body, running the injected-client @chaty/core completion
 * (completeMetaConnect for Messenger/IG, completeWhatsAppConnect for
 * WhatsApp), the FULL quota/entitlement decision for the fan-out this
 * completion can produce, and persisting every returned ConnectedEndpoint via
 * upsertChannelConnection (encrypted, withTenant, atomic).
 *
 * Whole-branch review (2026-07-27) fixes, all interlocking — read together:
 *
 * #2 "Graph mutations happen BEFORE the plan/limit gate" (orphaned
 * subscriptions): completeMetaConnect used to run the WHOLE flow — including
 * `subscribePageApp` for every Page and, for WhatsApp, `waRegisterPhone`
 * (which RESETS THE NUMBER'S 2FA PIN) — before the quota gate ever ran, so a
 * reject left chaty subscribed with zero local rows (disconnect, which works
 * off rows, could never unsubscribe them). Fixed by:
 *   - splitting the Meta flow into listMetaSignupPages (READ ONLY: exchange +
 *     list Pages) and completeMetaConnect (MUTATES: subscribe + build rows) —
 *     the quota gate below now runs BETWEEN them, against the REAL Page list,
 *     before any subscribePageApp call.
 *   - for WhatsApp, the tenant already gave us `phoneNumberId` in the request
 *     body — no Graph call is needed at all to decide reconnect-vs-new, so
 *     the gate runs before completeWhatsAppConnect is called at all.
 *   - capping the number of Pages processed per request (MAX_META_SIGNUP_PAGES)
 *     so an agency granting dozens of Pages can't turn one HTTP request into
 *     dozens of serial 20s-timeout Graph calls.
 *   - a best-effort COMPENSATING unsubscribePageApp (rejectMetaBatch below)
 *     for any Page already subscribed if the batch is still rejected after
 *     completion resolves (e.g. a concurrent request consumed the remaining
 *     quota between the early gate and the exact gate) — swallowed, logged
 *     secret-free, never blocks the rejection response.
 *
 * #3 "the quota gate overcounts, producing spurious 402s": gating on raw
 * `rows.length` is wrong two ways — a `failed` row never occupies quota
 * (activeConnectionCount excludes it), and a row that upserts onto an
 * ALREADY-connected (platform, externalRef) adds no new occupant at all. The
 * second one is the sharper bug: a tenant sitting exactly AT cap can never
 * re-run signup to rotate a token (the advertised Reconnect flow), because
 * "room for one more" always reads false at cap regardless of whether the
 * request is actually a rotation. Fixed by computing the projected/actual
 * counts against `listOccupyingConnectionRefs` (the tenant's existing
 * `${platform}:${externalRef}` set) rather than the raw row/Page count —
 * see metaProjectedNewRows / the `newOccupying` filter below.
 *
 * #1 "missing plan FEATURE gate": route.ts now gates `channel:whatsapp` /
 * `channel:messenger` up front (mirrors the sibling POST /api/admin/channels
 * route's `requirePlan` call byte-for-byte). `channel:instagram` can't be
 * gated up front — whether a signup produces an instagram row isn't known
 * until completion resolves which Pages have a linked IG account — so it's
 * checked HERE, per-row, on the real `rows`, and (like the quota gate)
 * rejects the WHOLE batch rather than silently dropping just the instagram
 * row(s) — same "reject, don't truncate" reasoning: truncating would leave
 * the tenant half-connected with no signal anything was dropped.
 *
 * #5 error trust boundary: a completion failure narrows to a MetaGraphError's
 * `.message` (contractually secret-free, see ./meta-graph) or the fixed
 * fallback "connect_failed" — same as before. NEW: the MetaGraphError's
 * numeric `code`/`subcode` are threaded through in the `ok:false` result too
 * (still no raw text) so route.ts can decide 4xx vs 5xx from the actual Graph
 * error code instead of string-matching `.message` against placeholder
 * strings it can never equal (the bug this fixes).
 */
import type { ChannelPlatform, ConnectedEndpoint, MetaGraphClient } from "@chaty/core";
import {
  channelFeature,
  completeMetaConnect,
  completeWhatsAppConnect,
  countChannels,
  listMetaSignupPages,
  listOccupyingConnectionRefs,
  MetaGraphError,
  upsertChannelConnection,
} from "@chaty/core";
import { z } from "zod";
// RELATIVE imports (not the `@/lib/*` aliases) — mirrors this file's own
// posture (see the module-level docstring above) and the sibling
// channels/_lib.ts's relative import of ../../../../lib/log: this module is
// the direct unit-under-test in meta-connect-route.test.ts, so it stays off
// the `@/` path aliases regardless of whether the vitest resolver has since
// been taught to resolve them for other call sites.
import {
  planBulkLimitBlock,
  planFeatureBlock,
  planLimitBlock,
  type PlanBlock,
} from "../../../../../../lib/entitlements";
import { createLogger, LOG_SOURCE } from "../../../../../../lib/log";

const log = createLogger(LOG_SOURCE.channelMeta);

/**
 * Sane bound on Pages processed per signup (issue #2). Each Page costs up to
 * 2 serial Graph calls (subscribePageApp + getPageInstagram), each with its
 * own DEFAULT_META_GRAPH_TIMEOUT_MS (20s) worst case — an agency granting
 * dozens of Pages would otherwise turn one HTTP request into dozens of serial
 * round trips. 25 Pages is generous for the SP1 target (single-location/small
 * multi-location merchants); revisit if a real agency use case needs more.
 */
const MAX_META_SIGNUP_PAGES = 25;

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
       * A short, secret-free reason code: a MetaGraphError#message
       * (contractually secret-free, see ./meta-graph), the fixed fallback
       * "connect_failed" for any other thrown value, the fixed code
       * "too_many_pages" (issue #2's per-request Page cap), or the fixed
       * code "plan_limit" when `block` is set (quota OR the instagram
       * feature gate — see module doc #1/#3).
       */
      error: string;
      /** MetaGraphError#code, when `error` came from one (issue #5) — route.ts uses this, NOT `error` text, to decide 4xx vs 5xx. */
      code?: number;
      /** MetaGraphError#subcode, when present. */
      subcode?: number;
      /** Set for the maxChannels/instagram-feature gates — route.ts renders this via planBlockResponse, the same 402/403 shape every other plan gate uses. */
      block?: PlanBlock;
    };

/** Narrow a caught completion error to the secret-free {error, code?, subcode?} shape (issue #5). */
function completionFailure(err: unknown): { ok: false; error: string; code?: number; subcode?: number } {
  if (err instanceof MetaGraphError) {
    return {
      ok: false,
      error: err.message,
      ...(err.code !== undefined ? { code: err.code } : {}),
      ...(err.subcode !== undefined ? { subcode: err.subcode } : {}),
    };
  }
  return { ok: false, error: "connect_failed" };
}

/**
 * Best-effort compensating unsubscribe (issue #2) for Pages that were
 * ALREADY subscribed by completeMetaConnect but whose row was NOT already
 * occupying quota before this request (i.e. genuinely new — a reconnect of
 * an already-occupying Page is never touched here, since rejecting the batch
 * leaves that Page's EXISTING row and EXISTING Graph subscription exactly as
 * they were). Swallows every compensation failure — it must never block the
 * rejection response the caller is already returning.
 */
async function compensateFreshSubscriptions(
  client: MetaGraphClient,
  rows: ConnectedEndpoint[],
  occupyingBefore: Set<string>,
): Promise<void> {
  const freshlySubscribed = rows.filter(
    (r) =>
      r.platform === "messenger" && r.status === "active" && !occupyingBefore.has(`messenger:${r.externalRef}`),
  );
  for (const row of freshlySubscribed) {
    const token = row.credentials["pageAccessToken"];
    if (typeof token !== "string") continue;
    try {
      await client.unsubscribePageApp(row.externalRef, token);
    } catch (err) {
      // Best-effort — never throws out of here. Secret-free (platform +
      // externalRef only, mirrors channels/_lib.ts's unsubscribeMetaFamily).
      log.warn("meta_connect_compensating_unsubscribe_failed", {
        platform: row.platform,
        externalRef: row.externalRef,
        reason: err instanceof MetaGraphError ? err.message : "graph_unsubscribe_error",
      });
    }
  }
}

/** Reject the whole Meta-group batch: best-effort compensate, then return the failure. */
async function rejectMetaBatch(
  client: MetaGraphClient,
  rows: ConnectedEndpoint[],
  occupyingBefore: Set<string>,
  block: PlanBlock,
): Promise<MetaConnectResult> {
  await compensateFreshSubscriptions(client, rows, occupyingBefore);
  return { ok: false, error: "plan_limit", block };
}

async function persistMetaGroupConnect(
  tenantId: string,
  input: Extract<MetaConnectInput, { platformGroup: "meta" }>,
  deps: MetaConnectDeps,
): Promise<MetaConnectResult> {
  let pages;
  try {
    // READ ONLY (issue #2) — no Meta-side mutation yet.
    pages = await listMetaSignupPages(deps.client, input.code);
  } catch (err) {
    return completionFailure(err);
  }

  if (pages.length > MAX_META_SIGNUP_PAGES) {
    return { ok: false, error: "too_many_pages" };
  }

  // One DB read, reused for BOTH the early worst-case projection below and
  // the authoritative post-completion count further down (issue #3).
  const occupying = await listOccupyingConnectionRefs(tenantId);

  // Issue #2/#3: worst-case projected NEW rows, computed BEFORE any
  // subscribePageApp call. A Page already occupying quota as `messenger`
  // contributes 0 — even in the worst case (a newly-linked IG that wasn't
  // there before) this is a token-rotation request, and the authoritative
  // exact check below (which DOES know the real outcome) still runs before
  // anything is persisted. A Page not already connected contributes the
  // worst case of 2 (messenger + a possibly-linked instagram).
  const projected = pages.reduce(
    (sum, page) => sum + (occupying.has(`messenger:${page.pageId}`) ? 0 : 2),
    0,
  );
  const preBlock = await planBulkLimitBlock(tenantId, "maxChannels", projected, countChannels);
  if (preBlock) {
    // Nothing has been mutated yet — no compensation needed.
    return { ok: false, error: "plan_limit", block: preBlock };
  }

  let rows: ConnectedEndpoint[];
  try {
    // MUTATES: subscribes every Page (and probes for a linked IG account).
    rows = await completeMetaConnect(deps.client, pages);
  } catch (err) {
    return completionFailure(err);
  }

  // Issue #1: instagram is gated separately from messenger — only knowable
  // now that completion has resolved which Pages have a linked IG account.
  // Reject the WHOLE batch (never silently drop just the instagram rows).
  if (rows.some((r) => r.platform === "instagram")) {
    const igBlock = await planFeatureBlock(tenantId, channelFeature("instagram"));
    if (igBlock) return rejectMetaBatch(deps.client, rows, occupying, igBlock);
  }

  // Issue #3: the AUTHORITATIVE (exact, not worst-case) gate — only rows
  // that are actually NEW (status "active" AND not already an occupying row
  // for this tenant) consume quota. Also closes the theoretical race between
  // the worst-case pre-check above and here (e.g. a concurrent connect
  // request consumed the remaining headroom in between).
  const newOccupying = rows.filter(
    (r) => r.status === "active" && !occupying.has(`${r.platform}:${r.externalRef}`),
  ).length;
  const exactBlock = await planBulkLimitBlock(tenantId, "maxChannels", newOccupying, countChannels);
  if (exactBlock) return rejectMetaBatch(deps.client, rows, occupying, exactBlock);

  const connections: PersistedMetaConnection[] = [];
  for (const row of rows) {
    // C5: upsertChannelConnection returns the bare id string — never `{id}`.
    const id = await upsertChannelConnection(tenantId, row);
    connections.push({ id, platform: row.platform, externalRef: row.externalRef, status: row.status });
  }
  return { ok: true, connections };
}

async function persistWhatsAppConnect(
  tenantId: string,
  input: Extract<MetaConnectInput, { platformGroup: "whatsapp" }>,
  deps: MetaConnectDeps,
): Promise<MetaConnectResult> {
  // Issue #2/#3: the phoneNumberId is already known from the request body —
  // no Graph call needed to decide reconnect-vs-new. A reconnect of an
  // ALREADY-occupying number always proceeds (token rotation must succeed
  // even exactly at cap); only a genuinely NEW number is quota-gated, and
  // that gate runs BEFORE completeWhatsAppConnect's waRegisterPhone call
  // (which resets the number's 2FA PIN) ever mutates anything.
  const occupying = await listOccupyingConnectionRefs(tenantId);
  const isReconnect = occupying.has(`whatsapp:${input.phoneNumberId}`);
  if (!isReconnect) {
    const block = await planLimitBlock(tenantId, "maxChannels", countChannels);
    if (block) return { ok: false, error: "plan_limit", block };
  }

  let row: ConnectedEndpoint;
  try {
    row = await completeWhatsAppConnect(deps.client, {
      code: input.code,
      wabaId: input.wabaId,
      phoneNumberId: input.phoneNumberId,
    });
  } catch (err) {
    return completionFailure(err);
  }

  const id = await upsertChannelConnection(tenantId, row);
  return {
    ok: true,
    connections: [{ id, platform: row.platform, externalRef: row.externalRef, status: row.status }],
  };
}

/**
 * Validate + run Embedded-Signup completion + persist one encrypted
 * channel_connections row per returned ConnectedEndpoint. Pure w.r.t. HTTP
 * (no NextRequest/NextResponse) so it is directly unit-testable with a mock
 * MetaGraphClient. See module doc for the full quota/entitlement contract.
 */
export async function persistMetaConnect(
  tenantId: string,
  raw: unknown,
  deps: MetaConnectDeps,
): Promise<MetaConnectResult> {
  const input = metaConnectBodySchema.parse(raw);
  return input.platformGroup === "whatsapp"
    ? persistWhatsAppConnect(tenantId, input, deps)
    : persistMetaGroupConnect(tenantId, input, deps);
}
