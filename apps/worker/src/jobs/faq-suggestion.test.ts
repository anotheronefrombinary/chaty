/**
 * FAQ-flywheel sweep wiring tests (SPEC §16.6). DB-free: @chaty/core's
 * draftFaqSuggestionsDue is mocked, so this pins the WORKER contract — the cron
 * constant, the payload schema/default, the queue's concurrency/singleton
 * config, and that the handler invokes the (idempotent) sweep exactly once per
 * job and fails a bad payload before touching it. The clustering + upsert logic
 * itself is a core property covered by the @chaty/core flywheel suite.
 */
import type { Job } from "pg-boss";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { draftFaqSuggestionsDue } = vi.hoisted(() => ({ draftFaqSuggestionsDue: vi.fn() }));
vi.mock("@chaty/core", () => ({ draftFaqSuggestionsDue }));

import { FAQ_SUGGESTION_CRON, faqSuggestionQueue } from "./faq-suggestion.js";
import { faqSuggestionPayloadSchema, QUEUES } from "./types.js";

function fakeJob(data: unknown): Job<unknown> {
  return {
    id: "fa9fa9fa-0000-4000-8000-000000000001",
    name: "test",
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  } as unknown as Job<unknown>;
}

beforeEach(() => {
  draftFaqSuggestionsDue.mockReset();
  draftFaqSuggestionsDue.mockResolvedValue({ tenantsProcessed: 3, draftsUpserted: 7 });
});

describe("faqSuggestionPayloadSchema", () => {
  it("defaults trigger to nightly for empty scheduled payloads", () => {
    expect(faqSuggestionPayloadSchema.parse({})).toEqual({ trigger: "nightly" });
    expect(faqSuggestionPayloadSchema.parse({ trigger: "manual" })).toEqual({ trigger: "manual" });
  });

  it("rejects an unknown trigger", () => {
    expect(faqSuggestionPayloadSchema.safeParse({ trigger: "whenever" }).success).toBe(false);
  });
});

describe("faqSuggestionQueue", () => {
  it("targets the faq_suggestion queue, serial + singleton", () => {
    expect(faqSuggestionQueue.name).toBe(QUEUES.faqSuggestion);
    expect(faqSuggestionQueue.workOptions.localConcurrency).toBe(1);
    expect(faqSuggestionQueue.queueOptions.policy).toBe("singleton");
  });

  it("runs nightly", () => {
    expect(FAQ_SUGGESTION_CRON).toBe("45 3 * * *");
  });

  it("calls the core sweep exactly once per job", async () => {
    await faqSuggestionQueue.handler([fakeJob({ trigger: "nightly" })]);
    expect(draftFaqSuggestionsDue).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed payload before running the sweep", async () => {
    await expect(faqSuggestionQueue.handler([fakeJob({ trigger: 123 })])).rejects.toThrow();
    expect(draftFaqSuggestionsDue).not.toHaveBeenCalled();
  });
});
