/**
 * Channel token-refresh sweep wiring tests (SP1 Connect design §10). DB-free:
 * @chaty/core's refreshDueTokens + HttpMetaGraphClient are mocked, so this
 * pins the WORKER contract — the cron constant, the payload schema, the
 * queue's retry/concurrency/singleton config, that the handler builds a real
 * client and invokes the sweep exactly once per job with the 7-day window,
 * that a bad payload never sweeps, and that a missing Meta app credential
 * no-ops instead of crashing (dormant pre-launch state, design doc §11). The
 * refresh BEHAVIOUR itself (which rows qualify, needs_reauth on failure) is a
 * DB property covered by the core channels suite; here we only prove wiring.
 */
import type { Job } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { refreshDueTokens, HttpMetaGraphClient } = vi.hoisted(() => ({
  refreshDueTokens: vi.fn(),
  // A regular `function`, not an arrow — the handler calls `new HttpMetaGraphClient(...)`,
  // and vitest's mock invokes the implementation via Reflect.construct(), which requires
  // a constructible function (arrow functions throw "is not a constructor" under `new`).
  HttpMetaGraphClient: vi.fn().mockImplementation(function (opts: unknown) {
    return { __opts: opts };
  }),
}));
vi.mock("@chaty/core", () => ({ refreshDueTokens, HttpMetaGraphClient }));

import {
  CHANNEL_TOKEN_REFRESH_CRON,
  CHANNEL_TOKEN_REFRESH_WITHIN_MS,
  channelTokenRefreshQueue,
} from "./channel-token-refresh.js";
import { DEAD_LETTER_QUEUE, QUEUES, channelTokenRefreshPayloadSchema } from "./types.js";

function fakeJob(data: unknown): Job<unknown> {
  return {
    id: "c4a4c4a4-0000-4000-8000-000000000001",
    name: "test",
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

beforeEach(() => {
  refreshDueTokens.mockReset();
  refreshDueTokens.mockResolvedValue({ refreshed: 2, needsReauth: 1, failed: 0 });
  HttpMetaGraphClient.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("channelTokenRefreshPayloadSchema", () => {
  it("defaults trigger to nightly-sweep for empty scheduled payloads", () => {
    expect(channelTokenRefreshPayloadSchema.parse({})).toEqual({ trigger: "nightly-sweep" });
    expect(channelTokenRefreshPayloadSchema.parse({ trigger: "manual" })).toEqual({
      trigger: "manual",
    });
  });

  it("rejects an unknown trigger and unknown keys (strict)", () => {
    expect(channelTokenRefreshPayloadSchema.safeParse({ trigger: "bogus" }).success).toBe(false);
    expect(
      channelTokenRefreshPayloadSchema.safeParse({ trigger: "nightly-sweep", extra: 1 }).success,
    ).toBe(false);
  });
});

describe("channelTokenRefreshQueue", () => {
  it("exposes the daily cron, the 7-day refresh window, and singleton retry config", () => {
    expect(CHANNEL_TOKEN_REFRESH_CRON).toBe("45 4 * * *");
    expect(CHANNEL_TOKEN_REFRESH_WITHIN_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(channelTokenRefreshQueue.name).toBe(QUEUES.channelTokenRefresh);
    expect(channelTokenRefreshQueue.workOptions.localConcurrency).toBe(1);
    expect(channelTokenRefreshQueue.queueOptions.policy).toBe("singleton");
    // SPEC §14.5 retry policy still applies (shared via defineQueue).
    expect(channelTokenRefreshQueue.queueOptions.retryLimit).toBe(5);
    expect(channelTokenRefreshQueue.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
  });

  it("skips the sweep when META_APP_ID/META_APP_SECRET are unset (dormant pre-launch)", async () => {
    await channelTokenRefreshQueue.handler([fakeJob({})]);
    expect(HttpMetaGraphClient).not.toHaveBeenCalled();
    expect(refreshDueTokens).not.toHaveBeenCalled();
  });

  it("builds a real client and refreshes due tokens exactly once per job when credentials exist", async () => {
    vi.stubEnv("META_APP_ID", "test-app-id");
    vi.stubEnv("META_APP_SECRET", "test-app-secret");

    await channelTokenRefreshQueue.handler([fakeJob({})]); // {} → trigger defaults to nightly-sweep

    expect(HttpMetaGraphClient).toHaveBeenCalledTimes(1);
    expect(HttpMetaGraphClient).toHaveBeenCalledWith({
      appId: "test-app-id",
      appSecret: "test-app-secret",
      graphVersion: undefined,
    });
    expect(refreshDueTokens).toHaveBeenCalledTimes(1);
    const [client, now, opts] = refreshDueTokens.mock.calls[0]!;
    expect(client).toBe(HttpMetaGraphClient.mock.results[0]?.value);
    expect(now).toBeInstanceOf(Date);
    expect(opts).toEqual({ withinMs: CHANNEL_TOKEN_REFRESH_WITHIN_MS });
  });

  it("validates the payload before sweeping — a bad trigger never builds a client or refreshes", async () => {
    vi.stubEnv("META_APP_ID", "test-app-id");
    vi.stubEnv("META_APP_SECRET", "test-app-secret");

    await expect(
      channelTokenRefreshQueue.handler([fakeJob({ trigger: "nope" })]),
    ).rejects.toThrow(/invalid payload/);
    expect(HttpMetaGraphClient).not.toHaveBeenCalled();
    expect(refreshDueTokens).not.toHaveBeenCalled();
  });
});
