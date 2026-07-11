/**
 * Sentry capture-helper tests (final-audit §14.5). Proves the two properties the
 * blind-surfaces fix depends on: captureServerException tags a caught 5xx with
 * the opaque tenant/conversation/source ids AND stays a zero-cost no-op until
 * SENTRY_DSN is set; and scrubEvent strips request bodies, cookies, sensitive
 * headers, and user PII before anything leaves the process (§14.6). The Sentry
 * SDK is mocked so no network / real client is loaded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captureException = vi.fn();
const setTag = vi.fn();
const scope = { setTag };
vi.mock("@sentry/nextjs", () => ({
  captureException,
  withScope: (cb: (s: typeof scope) => void) => cb(scope),
  getCurrentScope: () => scope,
}));

import { captureServerException, scrubEvent, sentryEnabled } from "./observability";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("captureServerException", () => {
  const prev = process.env.SENTRY_DSN;
  beforeEach(() => {
    captureException.mockClear();
    setTag.mockClear();
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = prev;
  });

  it("is a no-op when SENTRY_DSN is unset (never loads the SDK)", async () => {
    delete process.env.SENTRY_DSN;
    expect(sentryEnabled()).toBe(false);
    captureServerException(new Error("x"), { tenantId: "t1", tags: { source: "widget_chat" } });
    await flush();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("captures with tenant / conversation / custom-source tags when enabled", async () => {
    process.env.SENTRY_DSN = "https://pub@example.ingest.sentry.io/1";
    const err = new Error("boom");
    captureServerException(err, {
      tenantId: "t1",
      conversationId: "c1",
      tags: { source: "stripe_webhook", event_type: "checkout.session.completed" },
    });
    await flush();
    expect(captureException).toHaveBeenCalledWith(err);
    expect(setTag).toHaveBeenCalledWith("tenant_id", "t1");
    expect(setTag).toHaveBeenCalledWith("conversation_id", "c1");
    expect(setTag).toHaveBeenCalledWith("source", "stripe_webhook");
    expect(setTag).toHaveBeenCalledWith("event_type", "checkout.session.completed");
  });
});

describe("scrubEvent (PII scrub)", () => {
  it("strips POST bodies, cookies, sensitive headers, and the user object", () => {
    const event = {
      request: {
        data: { message: "secret customer text" },
        cookies: { session: "abc" },
        headers: {
          Cookie: "session=abc",
          "Stripe-Signature": "sig",
          "X-Telegram-Bot-Api-Secret-Token": "tok",
          "X-Ok": "keep",
        },
      },
      user: { ip_address: "1.2.3.4", email: "a@b.com" },
    } as unknown as Parameters<typeof scrubEvent>[0];

    const out = scrubEvent(event) as unknown as {
      request: { data?: unknown; cookies?: unknown; headers: Record<string, string> };
      user?: unknown;
    };
    expect(out.request.data).toBeUndefined();
    expect(out.request.cookies).toBeUndefined();
    expect(out.request.headers["Cookie"]).toBe("[redacted]");
    expect(out.request.headers["Stripe-Signature"]).toBe("[redacted]");
    expect(out.request.headers["X-Telegram-Bot-Api-Secret-Token"]).toBe("[redacted]");
    expect(out.request.headers["X-Ok"]).toBe("keep");
    expect(out.user).toBeUndefined();
  });
});
