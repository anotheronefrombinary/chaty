/**
 * Abuse gate counter store (SPEC §14.1).
 *
 * The spec's durable target is an UNLOGGED Postgres table (upsert-increment,
 * pruned hourly) — "adequate below ~10 req/s; move to Redis only when measured
 * contention says so." That table is a `packages/db` migration owned by the DB
 * layer; it does not exist yet, and the `chaty_app` role cannot CREATE it. So
 * this ships a fixed-window IN-PROCESS limiter behind a small interface: correct
 * and deterministic for the single-process dev/keyless stack and the tests, and
 * a drop-in seam for the durable store once the `rate_counters` table lands
 * (swap the default `rateLimiter` for a Postgres-backed RateLimiter).
 *
 * Fixed window (not sliding): each key holds a count and a reset time; the first
 * hit of a new window resets both. `hit` returns whether the caller is within
 * `limit` for the current window. Injectable clock for tests.
 */

export interface RateLimitResult {
  /** True iff this hit is within `limit` for the current window. */
  allowed: boolean;
  /** Requests remaining in the window after this hit (never negative). */
  remaining: number;
  limit: number;
  /** ms until the current window resets. */
  resetMs: number;
}

export interface RateLimiter {
  /**
   * Record one hit against `key` and report whether it is allowed.
   * @param limit   max hits per window
   * @param windowMs window length in ms
   */
  hit(key: string, limit: number, windowMs: number): RateLimitResult;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/** Prune sweep runs when the map grows past this, dropping expired buckets. */
const PRUNE_THRESHOLD = 10_000;

export class InMemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  hit(key: string, limit: number, windowMs: number): RateLimitResult {
    const t = this.now();
    if (this.buckets.size > PRUNE_THRESHOLD) this.prune(t);

    let bucket = this.buckets.get(key);
    if (!bucket || t >= bucket.resetAt) {
      bucket = { count: 0, resetAt: t + windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;

    const allowed = bucket.count <= limit;
    const remaining = Math.max(0, limit - bucket.count);
    return { allowed, remaining, limit, resetMs: Math.max(0, bucket.resetAt - t) };
  }

  private prune(t: number): void {
    for (const [key, bucket] of this.buckets) {
      if (t >= bucket.resetAt) this.buckets.delete(key);
    }
  }
}

/**
 * Process-wide default limiter. One instance per web process — fine for a single
 * container (the §14.1 posture); horizontal scale-out needs the shared durable
 * store noted above.
 */
export const rateLimiter: RateLimiter = new InMemoryRateLimiter();
