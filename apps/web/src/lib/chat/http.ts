/**
 * Small HTTP helpers shared by the /v1 widget routes: client-IP extraction and
 * outcome-stamped JSON / streamed responses. The X-Chaty-Outcome header lets the
 * widget (and tests) read the decision without parsing the body.
 */
import { OUTCOME_HEADER, type ChatOutcome } from "./constants";

/**
 * Best-effort client IP for the per-IP abuse buckets (§14.1); "unknown" when absent.
 *
 * Prefer X-Real-IP: nginx sets it to $remote_addr — the true client IP resolved
 * from CF-Connecting-IP via `set_real_ip_from <cloudflare ranges>` +
 * `real_ip_header CF-Connecting-IP` — and OVERWRITES any client-supplied value,
 * so it is not spoofable through the proxy. X-Forwarded-For must NOT be trusted
 * first: nginx builds it with `$proxy_add_x_forwarded_for`, which appends the real
 * IP to the RIGHT of whatever the client sent, so the leftmost element is fully
 * attacker-controlled — trusting it lets an attacker rotate the header to mint a
 * fresh rate-limit bucket per request and defeat the per-IP caps. XFF (leftmost)
 * stays only as a fallback for non-proxied/local contexts where X-Real-IP is
 * absent; behind nginx (production) X-Real-IP is always present, so that path
 * never runs in prod.
 */
export function clientIp(headers: Headers): string {
  const real = headers.get("x-real-ip");
  if (real && real.trim() !== "") return real.trim();
  const fwd = headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  return "unknown";
}

/** JSON response with the outcome header stamped. */
export function jsonWithOutcome(
  body: unknown,
  status: number,
  outcome: ChatOutcome,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({ "Content-Type": "application/json", [OUTCOME_HEADER]: outcome });
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Re-wrap an already-built streaming Response (runAgent's UI-message stream),
 * merging in the outcome header. Building a fresh Response around the same body
 * keeps header control regardless of the source Response's header mutability.
 */
export function withOutcomeHeader(res: Response, outcome: ChatOutcome): Response {
  const headers = new Headers(res.headers);
  headers.set(OUTCOME_HEADER, outcome);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
