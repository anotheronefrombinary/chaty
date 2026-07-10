/**
 * §10 wk6 public-signup anti-abuse — factored out of route.ts so it is
 * unit-testable without a real better-auth session (and so route.ts keeps only
 * Next route exports; underscore-prefixed = never a route segment).
 *
 * Two gates, both reusing the widget abuse stack:
 *   1. per-IP tenant-provisioning rate limit (durable rate_counters, §14.1) —
 *      bounds a script that spins up many tenants, each of which is a LiteLLM
 *      key + credit-free playground access on the internal key (§5.4/§14.2).
 *   2. Cloudflare Turnstile, ARMED only when TURNSTILE_SECRET_KEY is set
 *      (currently empty → skipped; the wiring lights up the moment a key lands).
 *
 * EMAIL-VERIFIED signup is DEFERRED: there is no transactional email provider
 * yet (SPEC §17.4). When one lands, additionally gate provisioning on
 * session.user.emailVerified in route.ts. ASN-level limiting is likewise
 * deferred — no GeoIP/ASN database in this environment, so IP is the proxy.
 */
import { NextResponse } from "next/server";
import { HOUR_MS, LIMITS } from "../../../../lib/chat/constants";
import { clientIp } from "../../../../lib/chat/http";
import type { RateLimiter } from "../../../../lib/chat/rate-limit";
import { turnstileConfigured, type verifyTurnstile } from "../../../../lib/chat/turnstile";

export interface BootstrapGuardDeps {
  rateLimiter: RateLimiter;
  verifyTurnstile: typeof verifyTurnstile;
  env: Record<string, string | undefined>;
}

/**
 * Run the signup anti-abuse gates. Returns a NextResponse to short-circuit the
 * request with (429 rate-limited / 403 challenge), or null to proceed.
 */
export async function bootstrapAntiAbuse(
  headers: Headers,
  turnstileToken: string | undefined,
  deps: BootstrapGuardDeps,
): Promise<NextResponse | null> {
  const ip = clientIp(headers);

  const hit = await deps.rateLimiter.hit(`signup:ip:${ip}`, LIMITS.signupIpPerHour, HOUR_MS);
  if (!hit.allowed) {
    return NextResponse.json(
      {
        error: "rate_limited",
        message: "Too many signups from this network right now — please try again later.",
      },
      { status: 429 },
    );
  }

  if (turnstileConfigured(deps.env)) {
    const solved = await deps.verifyTurnstile(turnstileToken, { remoteIp: ip, env: deps.env });
    if (!solved) {
      return NextResponse.json(
        { error: "turnstile_failed", challenge: true, message: "Please complete the challenge." },
        { status: 403 },
      );
    }
  }

  return null;
}
