/**
 * channel_token_refresh queue — SP1 Connect (design doc §10 token lifecycle):
 * the DAILY sweep that keeps per-tenant Meta/WhatsApp channel_connections
 * tokens alive before they expire.
 *
 * expires_at is nullable (design doc §5, C6): EVERY messenger/instagram/
 * whatsapp row this SP1 connect flow writes has expires_at: null (a Page
 * token derived from the long-lived FB user token does not carry its own
 * expiry; WhatsApp Embedded-Signup tokens are likewise non-expiring here) —
 * so in practice this sweep no-ops for all of them by design, every run.
 * needs_reauth (below) is the real lifecycle signal for these rows, not this
 * refresh-by-expiry loop. The sweep stays generic (it only acts on whatever
 * expires_at a row actually carries) so it still serves any future channel
 * with a genuinely refreshable token. @chaty/core's refreshDueTokens():
 *   - reads every channel_connections row (cross-tenant, ids + expires_at
 *     only — the §3 rollup-style read) whose expires_at is non-null and
 *     falls within the next CHANNEL_TOKEN_REFRESH_WITHIN_MS,
 *   - inside that row's own withTenant() and its own try/catch (C8 — one bad
 *     row never aborts the sweep), calls the injected MetaGraphClient to mint
 *     a fresh long-lived token and re-encrypt + upsert it, or on a
 *     revoked/invalid token (Graph error 190) calls markNeedsReauth() so the
 *     admin surfaces "Reconnect" instead of a silently-failing send.
 *
 * The real Graph HTTP client needs META_APP_ID + META_APP_SECRET (design doc
 * §8, founder inputs). Until the founder provisions the Meta app those are
 * unset — the sweep no-ops cleanly (same DORMANT convention as
 * messenger/meta.ts's metaAppSecret()) rather than dead-lettering daily.
 *
 * A DEDICATED queue (concurrency 1, singleton) keeps this off the
 * reconciliation/retention/allowance/sync/ingest lanes, matching
 * retention.ts/allowance.ts: self-contained, no fan-out enqueuer.
 *
 * INTEGRATOR: registered in src/index.ts (this task) — see the schedule block.
 */
import { HttpMetaGraphClient, refreshDueTokens, type MetaGraphClient } from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import {
  QUEUES,
  channelTokenRefreshPayloadSchema,
  type ChannelTokenRefreshPayload,
} from "./types.js";

/** Act on rows whose expires_at falls within the next 7 days (design doc §10). */
export const CHANNEL_TOKEN_REFRESH_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

/** Daily at 04:45 UTC — after the 04:15 catalog-translate reconcile. */
export const CHANNEL_TOKEN_REFRESH_CRON = "45 4 * * *";

/**
 * META_APP_ID + META_APP_SECRET straight from env (not requireEnv): unset is a
 * valid pre-launch state (dormant, design doc §11 risk note "a founder/ops
 * dependency, not a code blocker"), not a crash.
 */
function metaAppCredentials(
  env: Record<string, string | undefined> = process.env,
): { appId: string; appSecret: string; graphVersion: string | undefined } | null {
  const appId = env.META_APP_ID?.trim();
  const appSecret = env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) return null;
  return { appId, appSecret, graphVersion: env.META_GRAPH_VERSION?.trim() || undefined };
}

export const channelTokenRefreshQueue = defineQueue({
  name: QUEUES.channelTokenRefresh,
  payload: channelTokenRefreshPayloadSchema,
  // Serial: one sweep at a time avoids two runs refreshing (and re-encrypting)
  // the same row concurrently.
  concurrency: 1,
  // Singleton (like retention/allowance): at most one refresh sweep active
  // cluster-wide, so an overlapping manual trigger queues behind the scheduled run.
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("channel token-refresh sweep started (SP1 Connect design §10)", {
      queue: QUEUES.channelTokenRefresh,
      jobId: job.id,
      trigger: payload.trigger,
    });

    const creds = metaAppCredentials();
    if (!creds) {
      log.info(
        "channel token-refresh sweep skipped — META_APP_ID/META_APP_SECRET unset (dormant)",
        { queue: QUEUES.channelTokenRefresh, jobId: job.id },
      );
      return;
    }

    const client: MetaGraphClient = new HttpMetaGraphClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      // exactOptionalPropertyTypes: omit the key entirely rather than pass
      // `graphVersion: undefined` (HttpMetaGraphClientOptions declares it
      // optional-string, not string | undefined).
      ...(creds.graphVersion !== undefined ? { graphVersion: creds.graphVersion } : {}),
    });
    const result = await refreshDueTokens(client, new Date(), {
      withinMs: CHANNEL_TOKEN_REFRESH_WITHIN_MS,
    });

    log.info("channel token-refresh sweep complete", {
      queue: QUEUES.channelTokenRefresh,
      jobId: job.id,
      trigger: payload.trigger,
      refreshed: result.refreshed,
      needsReauth: result.needsReauth,
      failed: result.failed,
    });
  },
});

/**
 * Manual trigger (alongside the daily cron): refresh any due tokens right now
 * — e.g. right after the founder rotates META_APP_SECRET. Returns the job id,
 * or null when the singleton policy suppressed a duplicate.
 */
export async function enqueueChannelTokenRefreshSweep(boss: PgBoss): Promise<string | null> {
  return boss.send(
    QUEUES.channelTokenRefresh,
    { trigger: "manual" } satisfies ChannelTokenRefreshPayload,
  );
}
