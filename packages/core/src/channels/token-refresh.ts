/**
 * Token-refresh sweep (SP1 §5/§9, SHARED CONTRACT v2 C6/C8) — keeps
 * channel_connections' access tokens fresh so a near-expiry token never
 * silently starts failing on the next send/webhook. expires_at is nullable
 * (§5): non-expiring tokens are simply never selected — only rows with a
 * non-null expires_at at-or-before `now + withinMs` are "due". Per C6, EVERY
 * row Task 4/5's completions produce (messenger/instagram/whatsapp) is
 * written with expires_at: null — a Page token derived from the long-lived
 * FB user token does not carry its own expiry and cannot be refreshed with
 * grant_type=fb_exchange_token, and WhatsApp Embedded-Signup tokens are
 * likewise non-expiring here. This sweep therefore correctly NO-OPS for
 * every SP1 connect row by design — that is correct, not a bug. It remains
 * generic (keyed off whatever `expires_at` a row actually carries) so it
 * still serves any FUTURE channel with a genuinely refreshable token. The
 * real lifecycle mechanism for Meta/WhatsApp rows is C8 below: a Graph 190
 * (invalid/expired token) flips a row to needs_reauth so the merchant
 * reconnects — this is a real deliverable, not just a helper call.
 *
 * Mirrors the §3 rollup-style ops-exception sweep pattern used by the
 * idle-analysis/FAQ-flywheel job (packages/core/src/analysis/flywheel.ts
 * draftFaqSuggestionsDue): an ids-only cross-tenant DISCOVERY read on the
 * BYPASSRLS dispatcher role (dangerouslyCrossTenantDb) finds WHICH rows are
 * due, then every actual read/decrypt/re-encrypt/write for a discovered row
 * runs inside withTenant(tenantId) on the RLS-bound app role — the
 * dispatcher role only ever sees (id, tenant_id), never a credential.
 *
 * C8: each due row is processed in its OWN try/catch — one bad row (a
 * MetaGraphError, or any other failure) must NEVER abort the sweep for the
 * rest of the discovered rows. A MetaGraphError with `.code === 190`
 * (invalid/expired token) calls markNeedsReauth(tenantId, id) and counts
 * toward `needsReauth`; any other error counts toward `failed`. That
 * markNeedsReauth call is itself wrapped in its own try/catch: it opens a
 * fresh withTenant transaction and does not swallow errors, so a failure
 * THERE (transient DB error, dropped connection, lock timeout) degrades to
 * `failed` instead of escaping and aborting every remaining row — the
 * per-row isolation guarantee holds even when the recovery path fails. A row
 * that vanishes between the discovery read and the per-row re-read (deleted/
 * disconnected concurrently) also counts toward `failed`, so
 * refreshed+needsReauth+failed always equals the discovered-row count.
 */
import { channelConnections, dangerouslyCrossTenantDb, withTenant } from "@chaty/db";
import { decryptCredential, encryptCredential } from "../crypto/credential";
import { drizzleOperators } from "../products/operators";
import { markNeedsReauth } from "./connections";
import { MetaGraphError, type MetaGraphClient } from "./meta-graph";
import type { ChannelPlatform } from "./types";

/**
 * The decrypted credentials object's access-token key, per platform — mirrors
 * each adapter's own credential schema (telegram/adapter.ts: botToken;
 * whatsapp/adapter.ts: accessToken; messenger/meta.ts + instagram/index.ts:
 * pageAccessToken — the C3 shapes). Every other key in the object
 * (phoneNumberId, pageId, wabaId, igId, …) is preserved untouched across a
 * refresh. Task 9's disconnect decryptToken mirrors this same map.
 */
const TOKEN_FIELD: Record<ChannelPlatform, string> = {
  telegram: "botToken",
  whatsapp: "accessToken",
  messenger: "pageAccessToken",
  instagram: "pageAccessToken",
};

export interface RefreshDueTokensOptions {
  /** Refresh rows whose expires_at is non-null and <= now + withinMs. */
  withinMs: number;
}

/** C8 — exactly these three fields; Task 7's worker handler logs all three. */
export interface RefreshDueTokensResult {
  /** Due rows whose token was refreshed and persisted. */
  refreshed: number;
  /** Due rows flipped to needs_reauth after a Graph 190 (invalid/expired token). */
  needsReauth: number;
  /** Due rows that failed for any other reason — never aborts the sweep. */
  failed: number;
}

/**
 * Refresh every channel_connections row, across ALL tenants, whose
 * expires_at is non-null and falls at-or-before `now + withinMs`. For each
 * due row: re-read it under withTenant (RLS), decrypt its credentials,
 * exchange its CURRENT token via client.getLongLivedToken, re-encrypt the
 * credentials object with the new token in the same field (every other key
 * preserved), and advance expires_at from `now` by the client's reported
 * expiresInSec — or clear it to null when the client reports no further
 * expiry (the token is now effectively non-expiring). C8: a per-row failure
 * never aborts the sweep — see module doc.
 */
export async function refreshDueTokens(
  client: MetaGraphClient,
  now: Date,
  options: RefreshDueTokensOptions,
): Promise<RefreshDueTokensResult> {
  const cutoff = new Date(now.getTime() + options.withinMs);
  const { and, eq, isNotNull, lte } = drizzleOperators();

  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids only,
  // dispatcher (BYPASSRLS) role. No credentials are read on this handle.
  //
  // Whole-branch review fix (Minor — item 6): restrict discovery to
  // status='active'. A disabled/failed/needs_reauth row's expires_at is
  // never advanced (a failed refresh leaves it exactly where it was, and
  // markNeedsReauth/disconnect never touch expires_at at all), so without
  // this filter such a row stays "due" FOREVER and gets re-swept every
  // night — calling Graph with a disconnected/invalid-token merchant's
  // stored token for no benefit (a needs_reauth row can only be fixed by the
  // merchant reconnecting, which upserts a fresh row; a disabled/failed row
  // should never be touched again at all).
  const due = await dangerouslyCrossTenantDb()
    .select({ id: channelConnections.id, tenantId: channelConnections.tenantId })
    .from(channelConnections)
    .where(
      and(
        eq(channelConnections.status, "active"),
        isNotNull(channelConnections.expiresAt),
        lte(channelConnections.expiresAt, cutoff),
      ),
    );

  let refreshed = 0;
  let needsReauth = 0;
  let failed = 0;

  for (const discovered of due) {
    try {
      const outcome = await withTenant(discovered.tenantId, async (tx) => {
        const rows = await tx
          .select({ platform: channelConnections.platform, credentials: channelConnections.credentials })
          .from(channelConnections)
          .where(
            and(
              eq(channelConnections.id, discovered.id),
              eq(channelConnections.tenantId, discovered.tenantId),
            ),
          )
          .limit(1);
        const row = rows[0];
        // Vanished between discovery and refresh (disconnected/deleted
        // concurrently). Minor-1 fix: this must still be counted, not
        // silently dropped — the result shape is locked to exactly
        // {refreshed, needsReauth, failed} (C8), so `failed` is the only
        // honest bucket for "failed to refresh a row that disappeared
        // mid-sweep" and keeps refreshed+needsReauth+failed == discovered.
        if (!row) return "vanished" as const;

        const field = TOKEN_FIELD[row.platform as ChannelPlatform] ?? "accessToken";
        const creds = decryptCredential<Record<string, unknown>>(row.credentials);
        const currentToken = creds[field];
        if (typeof currentToken !== "string" || currentToken.length === 0) {
          throw new Error(
            `refreshDueTokens: connection ${discovered.id} (${row.platform}) has no string "${field}" credential to refresh`,
          );
        }

        const next = await client.getLongLivedToken(currentToken);
        const newExpiresAt =
          next.expiresInSec !== undefined ? new Date(now.getTime() + next.expiresInSec * 1000) : null;
        const newCredentials = encryptCredential({ ...creds, [field]: next.accessToken });

        await tx
          .update(channelConnections)
          .set({ credentials: newCredentials, expiresAt: newExpiresAt })
          .where(
            and(
              eq(channelConnections.id, discovered.id),
              eq(channelConnections.tenantId, discovered.tenantId),
            ),
          );
        return "refreshed" as const;
      });
      if (outcome === "vanished") {
        failed++;
      } else {
        refreshed++;
      }
    } catch (err) {
      // C8: one bad row must never abort the sweep. A Graph 190 means the
      // stored token is invalid/expired — the merchant must reconnect, so
      // flip the row rather than retrying it forever on every future sweep.
      if (err instanceof MetaGraphError && err.code === 190) {
        try {
          await markNeedsReauth(discovered.tenantId, discovered.id);
          needsReauth++;
        } catch {
          // Important fix: markNeedsReauth opens its OWN withTenant
          // transaction and does not swallow errors — if that call itself
          // throws (transient DB error, dropped connection, lock timeout),
          // the exception must not be allowed to escape this catch block,
          // or it would propagate out of refreshDueTokens and abort every
          // remaining discovered row. Degrade to `failed` and keep going —
          // C8's "one bad row never aborts the sweep" guarantee has to hold
          // even when the recovery path (flipping to needs_reauth) fails.
          failed++;
        }
      } else {
        failed++;
      }
    }
  }

  return { refreshed, needsReauth, failed };
}
