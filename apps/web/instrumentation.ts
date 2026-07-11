/**
 * Next 16 instrumentation hook (SPEC §14.5 error tracking).
 *
 * DORMANT-WITH-ZERO-COST until SENTRY_DSN is set: both hooks short-circuit on
 * the DSN check BEFORE any `import("@sentry/nextjs")`, and the only static
 * import here is TYPE-ONLY (erased at compile time). So with no DSN — production
 * today, and the isolation suite's booted server — register() and onRequestError
 * load no SDK code and add nothing to server startup.
 *
 * register() loads the matching Sentry init config per runtime; onRequestError
 * is Next's native hook (15+) for errors thrown out of Server Components, route
 * handlers, middleware, and data fetching. NOTE: most chaty route handlers CATCH
 * their errors and return a 5xx JSON body (guardResponse / withRouteErrors), so
 * those never reach onRequestError — the caught path is captured via
 * captureServerException() in lib/observability.
 */
import type * as SentryNext from "@sentry/nextjs";

export async function register(): Promise<void> {
  if (!process.env["SENTRY_DSN"]) return;
  if (process.env["NEXT_RUNTIME"] === "nodejs") {
    await import("./sentry.server.config");
  }
  if (process.env["NEXT_RUNTIME"] === "edge") {
    await import("./sentry.edge.config");
  }
}

export async function onRequestError(
  ...args: Parameters<typeof SentryNext.captureRequestError>
): Promise<void> {
  if (!process.env["SENTRY_DSN"]) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.captureRequestError(...args);
}
