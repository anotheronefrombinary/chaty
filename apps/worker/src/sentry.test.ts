/**
 * Sentry wiring must be a CLEAN NO-OP when SENTRY_DSN is unset (SPEC §14.5) —
 * the worker has to run identically without a DSN. These tests assert the init
 * guard and that the capture/flush helpers never throw while dormant. We do NOT
 * exercise the DSN-present path: initialising a real client would open a
 * transport and mutate process-global handler state.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureWorkerException,
  flushSentry,
  initSentry,
  sentryEnabled,
} from "./sentry.js";

describe("worker Sentry (dormant without DSN)", () => {
  let savedDsn: string | undefined;

  beforeEach(() => {
    savedDsn = process.env["SENTRY_DSN"];
    delete process.env["SENTRY_DSN"];
  });

  afterEach(() => {
    if (savedDsn === undefined) delete process.env["SENTRY_DSN"];
    else process.env["SENTRY_DSN"] = savedDsn;
  });

  it("initSentry() returns false and stays disabled when SENTRY_DSN is unset", () => {
    expect(initSentry()).toBe(false);
    expect(sentryEnabled()).toBe(false);
  });

  it("captureWorkerException() is a no-op that never throws while dormant", () => {
    expect(() => captureWorkerException(new Error("boom"))).not.toThrow();
    expect(() =>
      captureWorkerException("string reason", {
        tenantId: "t-1",
        conversationId: "c-1",
        queue: "ingest",
        jobId: "42",
      }),
    ).not.toThrow();
  });

  it("flushSentry() resolves immediately while dormant", async () => {
    await expect(flushSentry()).resolves.toBeUndefined();
  });
});
