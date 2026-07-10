/**
 * GET /api/health — deep dependency health check (SPEC §14.5).
 *
 * Unauthenticated + fast, but REAL: probes DB + LiteLLM + the pg-boss substrate
 * and returns {ok, checks, version}, with 503 when a hard dependency is down.
 * Logic lives in ./check (shared verbatim with /healthz). Never cached.
 */
import { healthResponse } from "./check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Promise<Response> {
  return healthResponse();
}
