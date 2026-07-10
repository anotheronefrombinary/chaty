/**
 * Deep dependency health check (SPEC §14.5) shared by /api/health and /healthz.
 *
 * Fast, unauthenticated, and leak-free: it probes the ACTUAL dependencies of the
 * request path and reports a compact {ok, checks, version} — never a connection
 * string, base URL, key, or raw error. A HARD dependency being down flips `ok`
 * false and the HTTP status to 503 so external monitoring/alerting fires.
 *
 *   - db      (HARD): a `select 1` on the RLS-bound app pool.
 *   - litellm (HARD when MODEL_PROVIDER=litellm): GET the proxy's unprotected
 *     /health/liveliness with a short timeout. Under the keyless mock belt
 *     (MODEL_PROVIDER!=litellm) it is skipped and non-critical.
 *   - worker  (SOFT): best-effort presence of the pg-boss substrate, observed
 *     from the RLS-bound web role. A true per-process worker heartbeat needs a
 *     heartbeat table (phase-2 migration) — this is the cheap signal we have, so
 *     it never affects `ok`.
 *
 * NOTE this is the DEEP/readiness probe. Point a load balancer's liveness at a
 * shallower signal if you don't want a LiteLLM outage to rotate the web app out;
 * this endpoint deliberately goes red so the outage is visible.
 */
import { drizzleOperators } from "@chaty/core";
import { getAppDb } from "@chaty/db";
import { NextResponse } from "next/server";

import pkg from "../../../../package.json";

const DB_TIMEOUT_MS = 2_000;
const LITELLM_TIMEOUT_MS = 2_000;
const WORKER_TIMEOUT_MS = 1_500;

export interface HealthCheck {
  ok: boolean;
  /** Coarse, non-sensitive status token (never a raw error message). */
  status?: string;
  latencyMs?: number;
}

export interface HealthBody {
  ok: boolean;
  version: string;
  checks: {
    db: HealthCheck;
    litellm: HealthCheck;
    worker: HealthCheck;
  };
}

/** A cancelable timeout promise that rejects with Error("timeout"). */
function timeout(ms: number): { promise: Promise<never>; cancel: () => void } {
  let handle: ReturnType<typeof setTimeout>;
  const promise = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return { promise, cancel: () => clearTimeout(handle) };
}

/** HARD: the RLS-bound app pool answers a trivial query. */
async function checkDb(): Promise<HealthCheck> {
  const started = Date.now();
  const t = timeout(DB_TIMEOUT_MS);
  try {
    const { sql } = drizzleOperators();
    await Promise.race([getAppDb().execute(sql`select 1`), t.promise]);
    return { ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    return { ok: false, status: err instanceof Error && err.message === "timeout" ? "timeout" : "unreachable" };
  } finally {
    t.cancel();
  }
}

/** HARD (when provider=litellm): the proxy's unprotected liveliness endpoint. */
async function checkLiteLlm(
  env: Record<string, string | undefined>,
): Promise<{ result: HealthCheck; critical: boolean }> {
  if (env["MODEL_PROVIDER"] !== "litellm") {
    return { result: { ok: true, status: "skipped" }, critical: false };
  }
  const baseUrl = env["LITELLM_BASE_URL"];
  if (!baseUrl) {
    return { result: { ok: false, status: "unconfigured" }, critical: true };
  }
  const url = `${baseUrl.replace(/\/+$/, "")}/health/liveliness`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(LITELLM_TIMEOUT_MS),
      cache: "no-store",
    });
    return {
      result: res.ok ? { ok: true, latencyMs: Date.now() - started } : { ok: false, status: "unhealthy" },
      critical: true,
    };
  } catch (err) {
    const status = err instanceof Error && err.name === "TimeoutError" ? "timeout" : "unreachable";
    return { result: { ok: false, status }, critical: true };
  }
}

/** SOFT: cheap presence of the pg-boss substrate (not a per-process heartbeat). */
async function checkWorker(): Promise<HealthCheck> {
  const t = timeout(WORKER_TIMEOUT_MS);
  try {
    const { sql } = drizzleOperators();
    const res = await Promise.race([
      getAppDb().execute<{ present: boolean }>(
        sql`select to_regclass('pgboss.version') is not null as present`,
      ),
      t.promise,
    ]);
    const present = res.rows[0]?.present === true;
    // From the RLS-bound web role we can't tell "not installed" from "not
    // visible", so report a weak observability token, never a hard failure.
    return present ? { ok: true, status: "ok" } : { ok: true, status: "unobservable" };
  } catch {
    return { ok: true, status: "unobservable" };
  } finally {
    t.cancel();
  }
}

/** Run every check in parallel and compute the overall verdict + HTTP status. */
export async function runHealthChecks(
  env: Record<string, string | undefined> = process.env,
): Promise<{ status: number; body: HealthBody }> {
  const [db, litellm, worker] = await Promise.all([checkDb(), checkLiteLlm(env), checkWorker()]);

  // Overall ok = every CRITICAL check passed. Worker is soft (informational).
  const criticalOk = db.ok && (!litellm.critical || litellm.result.ok);

  const body: HealthBody = {
    ok: criticalOk,
    version: pkg.version,
    checks: { db, litellm: litellm.result, worker },
  };
  return { status: criticalOk ? 200 : 503, body };
}

/** The shared Response both route handlers return (no-store, correct status). */
export async function healthResponse(
  env: Record<string, string | undefined> = process.env,
): Promise<NextResponse> {
  const { status, body } = await runHealthChecks(env);
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
