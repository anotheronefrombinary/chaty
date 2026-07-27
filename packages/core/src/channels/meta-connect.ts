/**
 * Meta Embedded Signup completion — Messenger + Instagram (design §4/§6/§9,
 * SP1, SHARED CONTRACT v2 C6/C7). Pure: no DB, no encryption, no persistence.
 * Given the short-lived `code` the client JS SDK (Facebook Login for
 * Business) handed back, this walks the full Graph exchange and returns one
 * ConnectedEndpoint row per messaging surface; the web route
 * (apps/web/src/app/api/admin/channels/meta/connect/route.ts) persists them
 * via connections.ts's upsertChannelConnection.
 *
 * Flow (design §3/§4):
 *   1. exchangeCode(code)               -> short-lived user token
 *   2. getLongLivedToken(shortToken)    -> long-lived user token (~60d)
 *   3. listManagedPages(longLivedToken) -> every Page granted in this signup
 *   4. per Page, in its OWN try/catch (C7 — one Page's Graph failure must
 *      never discard another Page's already-successful connection):
 *        a. subscribePageApp(pageId, pageToken) — MANDATORY (design §3: no
 *           subscribed_apps call means Messenger/IG webhooks never arrive).
 *           Called even when the page has no linked IG account.
 *        b. emit a `messenger` row: externalRef = pageId, credentials =
 *           {pageId, pageAccessToken} (C3), status "active"
 *        c. getPageInstagram(pageId, pageToken) — if a Professional account is
 *           linked, emit an `instagram` row: externalRef = igId, credentials =
 *           {pageId, pageAccessToken, igId} (C3 — SAME pageToken drives both
 *           surfaces, design §3).
 *      On ANY failure in that Page's block, push ONE `messenger` row with
 *      status "failed" and metadata.error set (secret-free — Error#message
 *      only), and continue to the NEXT Page.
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
import type { MetaGraphClient } from "./meta-graph";

export interface CompleteMetaConnectInput {
  /** The short-lived code the Meta JS SDK (Login for Business) returned. */
  code: string;
  /** Discriminator the web route's zod body carries; always "meta" for this flow. */
  platformGroup: "meta";
}

export async function completeMetaConnect(
  client: MetaGraphClient,
  input: CompleteMetaConnectInput,
): Promise<ConnectedEndpoint[]> {
  const shortLived = await client.exchangeCode(input.code);
  // C6: the long-lived USER token's expiresInSec deliberately does NOT flow
  // onto any row below — see module doc. The exchange still runs once (a
  // long-lived user token is what listManagedPages needs to enumerate Pages).
  const longLived = await client.getLongLivedToken(shortLived.accessToken);

  const pages = await client.listManagedPages(longLived.accessToken);
  const rows: ConnectedEndpoint[] = [];

  for (const page of pages) {
    try {
      // Mandatory per design §3 — without this call NO Messenger/IG webhook for
      // this Page ever arrives, regardless of whether IG is linked.
      await client.subscribePageApp(page.pageId, page.pageAccessToken);

      rows.push({
        platform: "messenger",
        externalRef: page.pageId,
        credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken },
        expiresAt: null,
        metadata: { name: page.name, subscribedAt: new Date().toISOString() },
        status: "active",
      });

      const ig = await client.getPageInstagram(page.pageId, page.pageAccessToken);
      if (ig) {
        rows.push({
          platform: "instagram",
          externalRef: ig.igId,
          // SAME page token drives both surfaces (design §3).
          credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken, igId: ig.igId },
          expiresAt: null,
          metadata: { name: page.name, pageId: page.pageId, subscribedAt: new Date().toISOString() },
          status: "active",
        });
      }
    } catch (err) {
      // C7: one Page's Graph failure must never discard another Page's
      // already-successful connection — record this Page as failed
      // (secret-free: Error#message only, never a token) and keep going.
      rows.push({
        platform: "messenger",
        externalRef: page.pageId,
        credentials: { pageId: page.pageId, pageAccessToken: page.pageAccessToken },
        expiresAt: null,
        metadata: { name: page.name, error: err instanceof Error ? err.message : "graph_error" },
        status: "failed",
      });
    }
  }

  return rows;
}
