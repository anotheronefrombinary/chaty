/**
 * Meta Embedded Signup completion — Messenger + Instagram (design §4/§6/§9,
 * SP1, SHARED CONTRACT v2 C6/C7). Pure: no DB, no encryption, no persistence.
 * Given the short-lived `code` the client JS SDK (Facebook Login for
 * Business) handed back, this walks the full Graph exchange and returns one
 * ConnectedEndpoint row per messaging surface; the web route
 * (apps/web/src/app/api/admin/channels/meta/connect/route.ts) persists them
 * via connections.ts's upsertChannelConnection.
 *
 * Flow (design §3/§4), split across TWO exported functions (whole-branch
 * review fix, issue #2 "pre-mutation quota gate" — see listMetaSignupPages'
 * own doc below for why):
 *   1. exchangeCode(code)               -> short-lived user token       ┐
 *   2. getLongLivedToken(shortToken)    -> long-lived user token (~60d) ├ listMetaSignupPages — READ ONLY
 *   3. listManagedPages(longLivedToken) -> every Page granted in signup ┘
 *   4. per Page, TWO SEPARATE try/catch blocks (C7 — one Page's Graph failure
 *      must never discard another Page's already-successful connection; AND,
 *      within a single Page, the optional IG probe must never re-touch,
 *      duplicate, or downgrade the messenger row already emitted — a prior
 *      version shared one try/catch across both calls, so a `subscribePageApp`
 *      SUCCESS followed by a `getPageInstagram` failure pushed a SECOND row
 *      keyed `(messenger, pageId)` with status "failed", and
 *      upsertChannelConnection's upsert-by-`(tenant, platform, external_ref)`
 *      let that later row silently overwrite the genuinely active one — fixed
 *      by isolating the probe below):
 *        a. subscribePageApp(pageId, pageToken) — MANDATORY (design §3: no
 *           subscribed_apps call means Messenger/IG webhooks never arrive).
 *           Called even when the page has no linked IG account. On failure,
 *           push ONE `messenger` row with status "failed" and metadata.error
 *           set, then move to the NEXT Page (the IG probe below never runs).
 *        b. on success, emit a `messenger` row: externalRef = pageId,
 *           credentials = {pageId, pageAccessToken} (C3), status "active".
 *        c. in its OWN nested try/catch, getPageInstagram(pageId, pageToken)
 *           — if a Professional account is linked, emit an `instagram` row:
 *           externalRef = igId, credentials = {pageId, pageAccessToken, igId}
 *           (C3 — SAME pageToken drives both surfaces, design §3). If the
 *           probe throws, treat it like "no IG linked" — skip the instagram
 *           row and record a secret-free note on the ALREADY-EMITTED
 *           messenger row's own metadata (never a new/duplicate row, never a
 *           status downgrade).
 *      metadata.error/metadata.instagramProbeError only ever carry a
 *      `MetaGraphError#message` (the one module that contractually promises a
 *      secret-free message — see ./meta-graph) or the fixed reason code
 *      "connect_failed"; a generic `Error#message` (e.g. from a raw
 *      network/fetch failure) is NEVER trusted verbatim, because
 *      exchangeCode/getLongLivedToken put client_secret/code/
 *      fb_exchange_token in the request URL by Graph's own design, and
 *      `metadata` — unlike `credentials` — is persisted to the DB
 *      UNENCRYPTED (connections.ts only runs `credentials` through
 *      encryptCredential).
 *
 * C6 — every row's expiresAt is ALWAYS `null`. The long-lived exchange's
 * `expiresInSec` describes the USER token, not the derived Page access token
 * — a Page token obtained via /me/accounts does not carry its own expiry and
 * CANNOT be refreshed with grant_type=fb_exchange_token (that endpoint is for
 * short-lived USER tokens). Inheriting the user token's expiry onto a Page/IG
 * row would make Task 6's refresh sweep try (and fail) to fb_exchange_token a
 * Page token — actively harmful, not just unused. The real lifecycle signal
 * for these rows is C8 (needs_reauth on a Graph 190), not a refresh-by-expiry
 * loop; Task 6's sweep correctly no-ops for every row this function produces.
 *
 * All Graph HTTP is behind the injectable MetaGraphClient (./meta-graph,
 * Task 3) — this function never calls fetch directly and is fully
 * unit-testable against MockMetaGraphClient.
 */
import type { ConnectedEndpoint } from "./connections";
import { MetaGraphError, type MetaGraphClient } from "./meta-graph";

/** One Page granted in the Embedded-Signup flow, as returned by listManagedPages. */
export interface MetaSignupPage {
  pageId: string;
  name: string;
  pageAccessToken: string;
}

/**
 * Steps 1-3 of Embedded Signup — READ ONLY, no Meta-side mutation (exchangeCode
 * and getLongLivedToken only trade tokens; listManagedPages is a plain GET).
 * Whole-branch review fix (issue #2, "Graph mutations happen BEFORE the
 * plan/limit gate"): split out of completeMetaConnect so the web route
 * (apps/web/.../meta/connect/_lib.ts) can resolve the REAL granted Page list
 * and make its quota decision against it BEFORE completeMetaConnect's
 * subscribePageApp loop below ever mutates anything on Meta's side. Must run
 * EXACTLY ONCE per request regardless of what the caller does with the
 * result — Embedded Signup's `code` is a one-shot OAuth code and cannot be
 * exchanged twice.
 */
export async function listMetaSignupPages(client: MetaGraphClient, code: string): Promise<MetaSignupPage[]> {
  const shortLived = await client.exchangeCode(code);
  // C6: the long-lived USER token's expiresInSec deliberately does NOT flow
  // onto any row completeMetaConnect below produces — see module doc. The
  // exchange still runs once (a long-lived user token is what
  // listManagedPages needs to enumerate Pages).
  const longLived = await client.getLongLivedToken(shortLived.accessToken);
  return client.listManagedPages(longLived.accessToken);
}

/**
 * Step 4 — subscribe the app to every granted Page (MUTATES: this is the
 * call that actually turns Messenger/IG webhooks on) and build one
 * ConnectedEndpoint row per messaging surface. Takes the already-resolved
 * `pages` list (see listMetaSignupPages above) rather than a raw `code`, so
 * the caller can run its quota gate against the real Page list first with
 * ZERO Graph mutation (issue #2).
 */
export async function completeMetaConnect(
  client: MetaGraphClient,
  pages: MetaSignupPage[],
): Promise<ConnectedEndpoint[]> {
  const rows: ConnectedEndpoint[] = [];

  for (const page of pages) {
    // Hoisted once per Page (Minor fix) so the messenger and instagram rows
    // for the SAME Page carry an identical timestamp instead of two
    // millisecond-apart `new Date().toISOString()` calls.
    const subscribedAt = new Date().toISOString();
    let messengerRow: ConnectedEndpoint;

    try {
      // Mandatory per design §3 — without this call NO Messenger/IG webhook for
      // this Page ever arrives, regardless of whether IG is linked.
      await client.subscribePageApp(page.pageId, page.pageAccessToken);

      messengerRow = {
        platform: "messenger",
        externalRef: page.pageId,
        credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken },
        expiresAt: null,
        metadata: { name: page.name, subscribedAt },
        status: "active",
      };
      rows.push(messengerRow);
    } catch (err) {
      // C7: one Page's Graph failure must never discard another Page's
      // already-successful connection — record this Page as failed and keep
      // going. Trust boundary (Important fix): only a MetaGraphError's
      // message is contractually secret-free (./meta-graph) — any other
      // Error (e.g. a raw network/fetch failure, which can echo the request
      // URL, and exchangeCode/getLongLivedToken put client_secret/code in
      // that URL by Graph's own design) collapses to a fixed, safe reason —
      // metadata is persisted UNENCRYPTED (see module doc).
      rows.push({
        platform: "messenger",
        externalRef: page.pageId,
        credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken },
        expiresAt: null,
        metadata: { name: page.name, error: err instanceof MetaGraphError ? err.message : "connect_failed" },
        status: "failed",
      });
      continue;
    }

    // Critical fix: the IG probe gets its OWN nested try/catch, entirely
    // separate from the subscribePageApp+messenger-row block above. A probe
    // failure here must NEVER re-touch, duplicate, or downgrade the
    // messenger row already pushed for this Page — it is treated exactly
    // like "no IG linked" (skip the instagram row), with only a secret-free
    // note added to the EXISTING messenger row's metadata.
    try {
      const ig = await client.getPageInstagram(page.pageId, page.pageAccessToken);
      if (ig) {
        rows.push({
          platform: "instagram",
          externalRef: ig.igId,
          // SAME page token drives both surfaces (design §3).
          credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken, igId: ig.igId },
          expiresAt: null,
          metadata: { name: page.name, pageId: page.pageId, subscribedAt },
          status: "active",
        });
      }
    } catch (err) {
      messengerRow.metadata["instagramProbeError"] =
        err instanceof MetaGraphError ? err.message : "connect_failed";
    }
  }

  return rows;
}
