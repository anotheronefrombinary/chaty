/**
 * Abuse gate counter store (SPEC §14.1).
 *
 * The spec's durable target is an UNLOGGED Postgres table (upsert-increment,
 * pruned hourly) — "adequate below ~10 req/s; move to Redis only when measured
 * contention says so." That table (`rate_counters`) and its atomic
 * `incrementRateCounter` / `pruneRateCounters` helpers now live in `@chaty/db`,
 * so the wired default limiter is the DURABLE `PostgresRateLimiter`: caps hold
 * across processes and survive any single web-container restart.
 *
 * The `RateLimiter` interface is preserved so the handler wiring barely changes;
 * the one unavoidable shift is that `hit` is now `async` (a durable store is an
 * I/O call). `InMemoryRateLimiter` stays as the deterministic test double and a
 * process-local fallback with the identical (now-async) shape.
 *
 * Fixed window (not sliding): each key holds a count and a reset time; the first
 * hit of a new window resets both. `hit` returns whether the caller is within
 * `limit` for the current window.
 *
 * DB-UNAVAILABLE POSTURE (documented decision): for abuse *limiting*, a
 * transient DB error fails OPEN — the request is allowed. The rate limiter is
 * one gate among several (signed anon token, origin hint, atomic credit
 * reservation, per-tenant + platform kill switches, Turnstile), so a brief
 * counter outage widens the abuse window but never spends money or leaks data,
 * whereas failing CLOSED would take the whole widget offline on a hiccup. The
 * error is logged so the outage is visible.
 */
import {
  incrementRateCounter,
  pruneRateCounters,
  type RateCounterResult,
} from "@chaty/db";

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
   * @param limit    max hits per window
   * @param windowMs window length in ms
   */
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/** Prune sweep runs when the map grows past this, dropping expired buckets. */
const PRUNE_THRESHOLD = 10_000;

/**
 * In-process fixed-window limiter. Deterministic (injectable clock) — the test
 * double, and a viable single-process fallback. Not durable and not shared
 * across processes; the wired default is `PostgresRateLimiter` below.
 */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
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

/** Fire the hourly prune at most once per hour per process (see maybePrune). */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The §14.1 durable limiter, backed by the UNLOGGED `rate_counters` table via
 * `@chaty/db`'s atomic `incrementRateCounter`. Concurrent hits (even across
 * processes) serialize on the counter row, so the count is exact and the cap
 * cannot be overrun by a race. Non-tenant: the helper runs on the app pool with
 * no tenant GUC.
 */
export class PostgresRateLimiter implements RateLimiter {
  private readonly increment: typeof incrementRateCounter;
  private readonly prune: typeof pruneRateCounters;
  private readonly now: () => number;
  private lastPruneAt = 0;

  constructor(deps?: {
    increment?: typeof incrementRateCounter;
    prune?: typeof pruneRateCounters;
    now?: () => number;
  }) {
    this.increment = deps?.increment ?? incrementRateCounter;
    this.prune = deps?.prune ?? pruneRateCounters;
    this.now = deps?.now ?? Date.now;
  }

  async hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    // "Cheap inline delete" (§14.1): opportunistically sweep expired counters at
    // most once per hour per process, fire-and-forget so a hit never waits on it.
    // A pg-boss worker job calling pruneRateCounters() is the more robust option
    // for multi-process fleets (flagged to the worker agent); this keeps the
    // store self-pruning without one.
    this.maybePrune();

    const windowSec = Math.max(1, Math.round(windowMs / 1000));
    try {
      const r: RateCounterResult = await this.increment(key, windowSec, limit);
      return {
        allowed: r.allowed,
        remaining: r.remaining,
        limit: r.limit,
        resetMs: r.resetMs,
      };
    } catch (err) {
      // Fail OPEN on a transient DB error (see file header). Logged so the
      // counter outage is visible; the other §14.1 gates still apply.
      console.error(
        JSON.stringify({
          level: "error",
          source: "chaty.ratelimit",
          event: "rate_counter_unavailable",
          key,
          error: String(err),
        }),
      );
      return { allowed: true, remaining: limit, limit, resetMs: windowMs };
    }
  }

  private maybePrune(): void {
    const t = this.now();
    if (t - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.lastPruneAt = t;
    void this.prune().catch(() => {
      /* best-effort: prune failure is harmless (rows just linger until next sweep) */
    });
  }
}

/**
 * Process-wide default limiter — now the DURABLE Postgres-backed store (§14.1),
 * so caps hold across processes and restarts. Construction is a no-op (no DB
 * call at import time); the first `hit` opens the shared app pool lazily.
 */
export const rateLimiter: RateLimiter = new PostgresRateLimiter();
