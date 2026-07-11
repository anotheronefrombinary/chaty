/**
 * Monthly-allowance sweep wiring tests (SPEC §11.5). DB-free: @chaty/core's
 * grantAllowancesDue is mocked, so this pins the WORKER contract — the cron
 * constant, the payload schema, the queue's retry/concurrency/singleton config,
 * and that the handler invokes the (idempotent) sweep exactly once per job and
 * fails a bad payload before touching it. The GRANT idempotency itself (the
 * allowance_granted_period marker → at-most-once per calendar month) is a DB
 * property covered by the core subscriptions suite; here we only prove the wiring.
 */
import type { Job } from "pg-boss";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { grantAllowancesDue } = vi.hoisted(() => ({ grantAllowancesDue: vi.fn() }));
vi.mock("@chaty/core", () => ({ grantAllowancesDue }));

import { ALLOWANCE_SWEEP_CRON, allowanceQueue } from "./allowance.js";
import { DEAD_LETTER_QUEUE, QUEUES, allowancePayloadSchema } from "./types.js";

function fakeJob(data: unknown): Job<unknown> {
  return {
    id: "a11a11a1-0000-4000-8000-000000000001",
    name: "test",
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

beforeEach(() => {
  grantAllowancesDue.mockReset();
  grantAllowancesDue.mockResolvedValue({ period: "2026-07", processed: 3, granted: 2 });
});

describe("allowancePayloadSchema", () => {
  it("defaults trigger to monthly-sweep for empty scheduled payloads", () => {
    expect(allowancePayloadSchema.parse({})).toEqual({ trigger: "monthly-sweep" });
    expect(allowancePayloadSchema.parse({ trigger: "manual" })).toEqual({ trigger: "manual" });
  });

  it("rejects an unknown trigger and unknown keys (strict)", () => {
    expect(allowancePayloadSchema.safeParse({ trigger: "bogus" }).success).toBe(false);
    expect(allowancePayloadSchema.safeParse({ trigger: "monthly-sweep", extra: 1 }).success).toBe(
      false,
    );
  });
});

describe("allowanceQueue", () => {
  it("exposes the daily cron and singleton retry config", () => {
    expect(ALLOWANCE_SWEEP_CRON).toBe("15 0 * * *");
    expect(allowanceQueue.name).toBe(QUEUES.allowance);
    expect(allowanceQueue.workOptions.localConcurrency).toBe(1);
    expect(allowanceQueue.queueOptions.policy).toBe("singleton");
    // SPEC §14.5 retry policy still applies (shared via defineQueue).
    expect(allowanceQueue.queueOptions.retryLimit).toBe(5);
    expect(allowanceQueue.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
  });

  it("runs the due-allowance sweep exactly once per job (idempotent grant lives in core)", async () => {
    await allowanceQueue.handler([fakeJob({})]); // {} → trigger defaults to monthly-sweep
    expect(grantAllowancesDue).toHaveBeenCalledTimes(1);
    // No fan-out enqueuer to wire — the sweep is self-contained (called with no args).
    expect(grantAllowancesDue).toHaveBeenCalledWith();
  });

  it("validates the payload before sweeping — a bad trigger never grants", async () => {
    await expect(allowanceQueue.handler([fakeJob({ trigger: "nope" })])).rejects.toThrow(
      /invalid payload/,
    );
    expect(grantAllowancesDue).not.toHaveBeenCalled();
  });
});
