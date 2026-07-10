/**
 * Small HTTP helpers shared by the /v1 widget routes: client-IP extraction and
 * outcome-stamped JSON / streamed responses. The X-Chaty-Outcome header lets the
 * widget (and tests) read the decision without parsing the body.
 */
import { OUTCOME_HEADER, type ChatOutcome } from "./constants";

/** Best-effort client IP from proxy headers; "unknown" when absent. */
export function clientIp(headers: Headers): string {
  const fwd = headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = headers.get("x-real-ip");
  if (real && real.trim() !== "") return real.trim();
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
