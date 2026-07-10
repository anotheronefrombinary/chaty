/**
 * §17.3 platform-wide kill switch — the cached read used by the chat handler.
 *
 * `@chaty/db`'s `isPlatformPaused()` is a single-row lookup on the non-tenant
 * `platform_flags` table. The widget chat path is the hottest endpoint, so this
 * wraps it in a tiny process-local cache with a short TTL: the global pause is
 * an incident lever flipped rarely, and a few seconds of staleness before every
 * tenant degrades is an acceptable trade for not adding a DB round-trip to every
 * customer message.
 *
 * FAIL-SAFE on a read error: never black-hole the whole platform because one
 * counter/flag read hiccuped. We serve the last known value, or "not paused"
 * (open) if we have never read successfully — consistent with the DB helper,
 * whose missing-row case also reads as not paused. If the DB is genuinely down,
 * the request fails later at the atomic reservation anyway.
 */
import { isPlatformPaused } from "@chaty/db";

/** Short cache window — the pause is a rare incident lever, seconds of lag is fine. */
export const PLATFORM_PAUSE_TTL_MS = 5_000;

interface PauseCache {
  value: boolean;
  expiresAt: number;
}

let cache: PauseCache | null = null;

export interface PlatformPauseOptions {
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable reader (tests) — defaults to the @chaty/db lookup. */
  read?: () => Promise<boolean>;
  /** Override the cache TTL (tests). */
  ttlMs?: number;
}

/**
 * Is the platform globally paused (§17.3)? Cached for {@link PLATFORM_PAUSE_TTL_MS}
 * per process. Read by the chat handler on every message; wired as the default
 * `WidgetDeps.isPlatformPaused`.
 */
export async function isPlatformPausedCached(opts: PlatformPauseOptions = {}): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const read = opts.read ?? isPlatformPaused;
  const ttlMs = opts.ttlMs ?? PLATFORM_PAUSE_TTL_MS;

  const t = now();
  if (cache && t < cache.expiresAt) return cache.value;

  try {
    const value = await read();
    cache = { value, expiresAt: t + ttlMs };
    return value;
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        source: "chaty.platform",
        event: "platform_pause_read_failed",
        error: String(err),
      }),
    );
    // Fail-safe: last known value, else open (not paused).
    return cache?.value ?? false;
  }
}

/** Test seam — drop the cache so a fresh read happens next call. */
export function __resetPlatformPauseCache(): void {
  cache = null;
}
