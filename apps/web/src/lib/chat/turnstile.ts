/**
 * Cloudflare Turnstile server-side verification (SPEC §14.1 steps 0 and 6).
 *
 * The token minted at /v1/anon-token is Turnstile-gated, and a rate-limit breach
 * on /v1/chat returns { challenge: true }; the widget solves a fresh challenge
 * and resends. Both verify the token SERVER-SIDE here against Cloudflare's
 * siteverify. Gated on TURNSTILE_SECRET_KEY: with no secret set (the dev/keyless
 * default) Turnstile is disabled and these helpers no-op to "configured=false".
 */

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export function turnstileConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const secret = env.TURNSTILE_SECRET_KEY;
  return typeof secret === "string" && secret.trim() !== "";
}

export interface VerifyTurnstileOptions {
  remoteIp?: string;
  env?: Record<string, string | undefined>;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Verify a Turnstile token. Returns true when verification succeeds — OR when
 * Turnstile is not configured (dev). Any network/parse failure fails CLOSED
 * (false) when Turnstile IS configured, so a broken siteverify cannot silently
 * disable the gate.
 */
export async function verifyTurnstile(
  token: string | null | undefined,
  options: VerifyTurnstileOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  if (!turnstileConfigured(env)) return true; // disabled in dev
  const secret = env.TURNSTILE_SECRET_KEY as string;
  if (!token || typeof token !== "string") return false;

  const doFetch = options.fetchImpl ?? fetch;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (options.remoteIp) body.set("remoteip", options.remoteIp);
    const res = await doFetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch {
    return false; // fail closed
  }
}
