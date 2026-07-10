/**
 * GET /healthz — the SPEC §14.5 health path (alias of /api/health).
 *
 * Same deep dependency check as /api/health, exposed at the conventional
 * /healthz path monitoring tools and the synthetic canary expect. Not under
 * app/api or app/v1, so it is outside the isolation route-inventory matrix by
 * construction (it carries no tenant data — just DB/LiteLLM/worker liveness).
 */
import { healthResponse } from "@/app/api/health/check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Promise<Response> {
  return healthResponse();
}
