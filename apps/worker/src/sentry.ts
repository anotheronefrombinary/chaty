/**
 * Sentry error tracking for the worker (SPEC §14.5 — the final-audit "no Sentry /
 * error tracking" gap).
 *
 * DORMANT until SENTRY_DSN is set: initSentry() returns false and every capture/
 * flush helper short-circuits, so the worker runs identically with or without a
 * DSN. The founder activates it by providing SENTRY_DSN — no code change.
 *
 * We deliberately DISABLE Sentry's own uncaughtException / unhandledRejection
 * integrations. The worker already owns those handlers (index.ts) to enforce its
 * crash-then-supervisor-restart policy, and it calls captureWorkerException +
 * flushSentry inside them so the event is delivered BEFORE process.exit. Letting
 * both fire would double-report and race our exit.
 *
 * PII posture (CLAUDE.md iron rule 6): sendDefaultPii stays false, beforeSend
 * drops any request payload, and everything attached is opaque ids
 * (tenant_id / conversation_id / queue / job_id) — never message bodies or
 * credentials. Job payloads are ids by design (jobs/types.ts).
 */
import * as Sentry from "@sentry/node";

let enabled = false;

/** Initialise Sentry iff SENTRY_DSN is set. Returns whether it is now active. */
export function initSentry(): boolean {
  const dsn = process.env["SENTRY_DSN"];
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment:
      process.env["SENTRY_ENVIRONMENT"] ?? process.env["NODE_ENV"] ?? "production",
    release: process.env["SENTRY_RELEASE"],
    // Errors-only: the worker sends no performance traces.
    tracesSampleRate: 0,
    sendDefaultPii: false,
    // Keep our explicit crash handlers (index.ts) authoritative.
    integrations: (defaults) =>
      defaults.filter(
        (integration) =>
          integration.name !== "OnUncaughtException" &&
          integration.name !== "OnUnhandledRejection",
      ),
    beforeSend: (event) => {
      if (event.request) delete event.request.data;
      return event;
    },
  });
  enabled = true;
  return true;
}

/** Whether Sentry was initialised this run. */
export function sentryEnabled(): boolean {
  return enabled;
}

export interface WorkerCaptureContext {
  tenantId?: string;
  conversationId?: string;
  queue?: string;
  jobId?: string;
}

/** Capture a worker exception with id-only tags. No-op when Sentry is off. */
export function captureWorkerException(
  error: unknown,
  context?: WorkerCaptureContext,
): void {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    if (context?.tenantId) scope.setTag("tenant_id", context.tenantId);
    if (context?.conversationId) scope.setTag("conversation_id", context.conversationId);
    if (context?.queue) scope.setTag("queue", context.queue);
    if (context?.jobId) scope.setTag("job_id", context.jobId);
    Sentry.captureException(error);
  });
}

/**
 * Drain queued events before the process exits (crash handlers). Fast no-op when
 * Sentry is off; never throws — telemetry delivery must not block a crash exit.
 */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled) return;
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    // best-effort — swallow so the caller can still exit
  }
}
