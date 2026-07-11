/**
 * Server-runtime (Node.js) Sentry init — loaded by instrumentation.ts's
 * register() only when NEXT_RUNTIME === "nodejs". Entirely dormant until
 * SENTRY_DSN is set: sentryEnabled() gates Sentry.init(), so with no DSN this
 * module imports the SDK and does nothing else (clean no-op, never crashes).
 */
import * as Sentry from "@sentry/nextjs";
import { baseSentryOptions, scrubEvent, sentryEnabled } from "./src/lib/observability";

if (sentryEnabled()) {
  Sentry.init({
    ...baseSentryOptions(),
    // Strip bodies/cookies/secret headers/user PII (§14.5/§14.6). scrubEvent
    // mutates in place; return the SDK-typed event.
    beforeSend: (event) => {
      scrubEvent(event);
      return event;
    },
  });
}
