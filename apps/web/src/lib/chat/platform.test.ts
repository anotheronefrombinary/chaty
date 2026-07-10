/**
 * §17.3 platform-pause cached read — unit tests for the TTL cache and the
 * fail-safe read path (no DB; the underlying reader is injected).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { __resetPlatformPauseCache, isPlatformPausedCached } from "./platform";

beforeEach(() => __resetPlatformPauseCache());

describe("isPlatformPausedCached", () => {
  it("caches within the TTL (one underlying read), re-reads after it expires", async () => {
    let now = 1_000;
    let reads = 0;
    const read = async () => {
      reads++;
      return true;
    };
    const opts = { now: () => now, read, ttlMs: 5_000 };

    expect(await isPlatformPausedCached(opts)).toBe(true);
    expect(await isPlatformPausedCached(opts)).toBe(true);
    expect(reads).toBe(1); // second call served from cache

    now += 5_001; // TTL elapsed
    expect(await isPlatformPausedCached(opts)).toBe(true);
    expect(reads).toBe(2); // re-read after expiry
  });

  it("reflects a flag flip once the cache expires", async () => {
    let now = 0;
    let value = false;
    const opts = { now: () => now, read: async () => value, ttlMs: 1_000 };

    expect(await isPlatformPausedCached(opts)).toBe(false);
    value = true; // platform paused mid-window
    expect(await isPlatformPausedCached(opts)).toBe(false); // still cached
    now += 1_001;
    expect(await isPlatformPausedCached(opts)).toBe(true); // fresh read sees the flip
  });

  it("fails SAFE on a read error: last known value, else not-paused", async () => {
    // Never read successfully → open (not paused) rather than black-holing all tenants.
    const boom = async (): Promise<boolean> => {
      throw new Error("db down");
    };
    expect(await isPlatformPausedCached({ read: boom })).toBe(false);

    // Prime the cache with `true`, let it expire, then a failing read serves the
    // last known `true` (fail toward the safer, paused, last-known state).
    let now = 0;
    let ok = true;
    const read = async (): Promise<boolean> => {
      if (!ok) throw new Error("db down");
      return true;
    };
    const opts = { now: () => now, read, ttlMs: 100 };
    expect(await isPlatformPausedCached(opts)).toBe(true);
    ok = false;
    now += 101;
    expect(await isPlatformPausedCached(opts)).toBe(true); // stale-but-safe
  });
});
