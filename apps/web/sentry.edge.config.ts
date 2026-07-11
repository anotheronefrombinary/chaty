/**
 * Edge-runtime Sentry init — loaded by instrumentation.ts's register() only
 * when NEXT_RUNTIME === "edge". Same posture as the server config: dormant
 * until SENTRY_DSN is set (sentryEnabled() gates Sentry.init()), so it is a
 * clean no-op with no DSN and never crashes the edge runtime.
 */
import * as Sentry from "@sentry/nextjs";
import { baseSentryOptions, scrubEvent, sentryEnabled } from "./src/lib/observability";

if (sentryEnabled()) {
  Sentry.init({
    ...baseSentryOptions(),
    beforeSend: (event) => {
      scrubEvent(event);
      return event;
    },
  });
}
