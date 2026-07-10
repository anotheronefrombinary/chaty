/**
 * §10 wk6 signup anti-abuse — unit tests for bootstrapAntiAbuse with an injected
 * InMemoryRateLimiter and a fake Turnstile verifier (no session, no DB, no
 * network). Proves the per-IP provisioning cap and the Turnstile gate.
 */
import { describe, expect, it } from "vitest";
import { InMemoryRateLimiter } from "../../../../lib/chat/rate-limit";
import { LIMITS } from "../../../../lib/chat/constants";
import { bootstrapAntiAbuse, type BootstrapGuardDeps } from "./_guard";

function headersFor(ip: string): Headers {
  return new Headers({ "x-forwarded-for": ip });
}

/** Turnstile OFF (no secret) — the current keyless default. */
function depsNoTurnstile(rl = new InMemoryRateLimiter()): BootstrapGuardDeps {
  return {
    rateLimiter: rl,
    verifyTurnstile: async () => true,
    env: { TURNSTILE_SECRET_KEY: "" },
  };
}

describe("bootstrapAntiAbuse — per-IP rate limit", () => {
  it("allows up to the cap, then 429s the same IP", async () => {
    const deps = depsNoTurnstile();
    const ip = "203.0.113.7";

    for (let i = 0; i < LIMITS.signupIpPerHour; i++) {
      const res = await bootstrapAntiAbuse(headersFor(ip), undefined, deps);
      expect(res).toBeNull(); // within the cap → proceed
    }

    const blocked = await bootstrapAntiAbuse(headersFor(ip), undefined, deps);
    expect(blocked).not.toBeNull();
    expect(blocked?.status).toBe(429);
    expect(await blocked?.json()).toMatchObject({ error: "rate_limited" });
  });

  it("counts per IP — a different source is unaffected by another IP's burst", async () => {
    const deps = depsNoTurnstile();
    // Exhaust IP A.
    for (let i = 0; i <= LIMITS.signupIpPerHour; i++) {
      await bootstrapAntiAbuse(headersFor("198.51.100.1"), undefined, deps);
    }
    // IP B still gets through.
    const res = await bootstrapAntiAbuse(headersFor("198.51.100.2"), undefined, deps);
    expect(res).toBeNull();
  });
});

describe("bootstrapAntiAbuse — Turnstile gate", () => {
  const withSecret = { TURNSTILE_SECRET_KEY: "test-secret" };

  it("is skipped entirely when TURNSTILE_SECRET_KEY is unset (keyless default)", async () => {
    let called = false;
    const deps: BootstrapGuardDeps = {
      rateLimiter: new InMemoryRateLimiter(),
      verifyTurnstile: async () => {
        called = true;
        return true;
      },
      env: { TURNSTILE_SECRET_KEY: "" },
    };
    const res = await bootstrapAntiAbuse(headersFor("203.0.113.9"), undefined, deps);
    expect(res).toBeNull();
    expect(called).toBe(false); // verifier never invoked when unconfigured
  });

  it("403s when configured and the token fails verification", async () => {
    const deps: BootstrapGuardDeps = {
      rateLimiter: new InMemoryRateLimiter(),
      verifyTurnstile: async () => false,
      env: withSecret,
    };
    const res = await bootstrapAntiAbuse(headersFor("203.0.113.10"), "bad-token", deps);
    expect(res?.status).toBe(403);
    expect(await res?.json()).toMatchObject({ error: "turnstile_failed", challenge: true });
  });

  it("proceeds when configured and the token verifies", async () => {
    const deps: BootstrapGuardDeps = {
      rateLimiter: new InMemoryRateLimiter(),
      verifyTurnstile: async () => true,
      env: withSecret,
    };
    const res = await bootstrapAntiAbuse(headersFor("203.0.113.11"), "good-token", deps);
    expect(res).toBeNull();
  });
});
