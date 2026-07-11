/**
 * Server-runtime (Node.js) Sentry init — loaded by instrumentation.ts's
 * register() only when NEXT_RUNTIME === "nodejs". Entirely dormant until
 * SENTRY_DSN is set: sentryEnabled() gates Sentry.init(), so with no DSN this
 * module imports the SDK and does nothing else (clean no-op, never crashes).
 */
import * as Sentry from "@sentry/nextjs";
import { baseSentryOptions, sentryEnabled } from "./src/lib/observability";

if (sentryEnabled()) {
  Sentry.init({ ...baseSentryOptions() });
}
