/**
 * Data-retention sweep wiring tests (SPEC §14.6). DB-free: @chaty/core's
 * runRetentionSweep is mocked, so this pins the WORKER contract — the cron
 * constant, the payload schema, the queue's retry/concurrency/singleton config,
 * and that the handler invokes the (idempotent) sweep exactly once per job and
 * fails a bad payload before touching it. The retention BEHAVIOUR itself (scrub
 * old orders, delete old conversations, sweep orphan end_users, keep recent) is
 * a DB property covered by the core pii suite; here we only prove the wiring.
 */
import type { Job } from "pg-boss";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { runRetentionSweep } = vi.hoisted(() => ({ runRetentionSweep: vi.fn() }));
vi.mock("@chaty/core", () => ({ runRetentionSweep }));

import { RETENTION_SWEEP_CRON, retentionQueue } from "./retention.js";
import { DEAD_LETTER_QUEUE, QUEUES, retentionPayloadSchema } from "./types.js";

function fakeJob(data: unknown): Job<unknown> {
  return {
    id: "e7e7e7e7-0000-4000-8000-000000000001",
    name: "test",
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

beforeEach(() => {
  runRetentionSweep.mockReset();
  runRetentionSweep.mockResolvedValue({
    tenantsProcessed: 3,
    ordersScrubbed: 2,
    conversationsDeleted: 5,
    endUsersDeleted: 1,
    durationMs: 12,
  });
});

describe("retentionPayloadSchema", () => {
  it("defaults trigger to nightly-sweep for empty scheduled payloads", () => {
    expect(retentionPayloadSchema.parse({})).toEqual({ trigger: "nightly-sweep" });
    expect(retentionPayloadSchema.parse({ trigger: "manual" })).toEqual({ trigger: "manual" });
  });

  it("rejects an unknown trigger and unknown keys (strict)", () => {
    expect(retentionPayloadSchema.safeParse({ trigger: "bogus" }).success).toBe(false);
    expect(retentionPayloadSchema.safeParse({ trigger: "nightly-sweep", extra: 1 }).success).toBe(
      false,
    );
  });
});

describe("retentionQueue", () => {
  it("exposes the nightly cron and singleton retry config", () => {
    expect(RETENTION_SWEEP_CRON).toBe("30 3 * * *");
    expect(retentionQueue.name).toBe(QUEUES.retention);
    expect(retentionQueue.workOptions.localConcurrency).toBe(1);
    expect(retentionQueue.queueOptions.policy).toBe("singleton");
    // SPEC §14.5 retry policy still applies (shared via defineQueue).
    expect(retentionQueue.queueOptions.retryLimit).toBe(5);
    expect(retentionQueue.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
  });

  it("runs the retention sweep exactly once per job (idempotency lives in core)", async () => {
    await retentionQueue.handler([fakeJob({})]); // {} → trigger defaults to nightly-sweep
    expect(runRetentionSweep).toHaveBeenCalledTimes(1);
    // No fan-out enqueuer to wire — the sweep is self-contained (called with no args).
    expect(runRetentionSweep).toHaveBeenCalledWith();
  });

  it("validates the payload before sweeping — a bad trigger never deletes", async () => {
    await expect(retentionQueue.handler([fakeJob({ trigger: "nope" })])).rejects.toThrow(
      /invalid payload/,
    );
    expect(runRetentionSweep).not.toHaveBeenCalled();
  });
});
