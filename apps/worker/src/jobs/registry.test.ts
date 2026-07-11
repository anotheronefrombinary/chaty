import type { Job } from "pg-boss";
import { describe, expect, it } from "vitest";
import { defineQueue } from "./define.js";
import { queueRegistry } from "./registry.js";
import {
  DEAD_LETTER_QUEUE,
  QUEUES,
  analysisPayloadSchema,
  ingestPayloadSchema,
  rollupPayloadSchema,
  syncPayloadSchema,
  webhookPayloadSchema,
} from "./types.js";

const TENANT_ID = "78be47ff-cf03-4851-a797-61b75b178484";
const OTHER_ID = "11111111-2222-4333-8444-555555555555";

function fakeJob(data: unknown): Job<unknown> {
  return {
    id: "8b7f3f9a-0000-4000-8000-000000000001",
    name: "test",
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    signal: new AbortController().signal,
  };
}

describe("payload schemas", () => {
  it("accept well-formed payloads", () => {
    expect(ingestPayloadSchema.parse({ tenantId: TENANT_ID, documentId: OTHER_ID })).toEqual({
      tenantId: TENANT_ID,
      documentId: OTHER_ID,
    });
    expect(
      syncPayloadSchema.safeParse({
        tenantId: TENANT_ID,
        connectionId: OTHER_ID,
        platform: "woocommerce",
        trigger: "nightly",
      }).success,
    ).toBe(true);
    expect(
      webhookPayloadSchema.safeParse({ provider: "stripe", eventId: "evt_123" }).success,
    ).toBe(true);
    expect(
      analysisPayloadSchema.safeParse({ tenantId: TENANT_ID, conversationId: OTHER_ID }).success,
    ).toBe(true);
  });

  it("reject non-uuid ids, unknown providers, and unknown keys (strict)", () => {
    expect(ingestPayloadSchema.safeParse({ tenantId: "nope", documentId: OTHER_ID }).success).toBe(
      false,
    );
    expect(
      webhookPayloadSchema.safeParse({ provider: "paypal", eventId: "evt_1" }).success,
    ).toBe(false);
    expect(webhookPayloadSchema.safeParse({ provider: "stripe", eventId: "" }).success).toBe(false);
    expect(
      ingestPayloadSchema.safeParse({ tenantId: TENANT_ID, documentId: OTHER_ID, extra: 1 })
        .success,
    ).toBe(false);
  });

  it("rollup payload defaults trigger to cron for empty scheduled payloads", () => {
    expect(rollupPayloadSchema.parse({})).toEqual({ trigger: "cron" });
    expect(rollupPayloadSchema.parse({ trigger: "manual" })).toEqual({ trigger: "manual" });
  });
});

describe("defineQueue", () => {
  it("validates before processing and rejects bad payloads without calling process", async () => {
    const processed: unknown[] = [];
    const queue = defineQueue({
      name: QUEUES.ingest,
      payload: ingestPayloadSchema,
      concurrency: 2,
      process: async (payload) => {
        processed.push(payload);
      },
    });

    await expect(queue.handler([fakeJob({ tenantId: "not-a-uuid" })])).rejects.toThrow(
      /invalid payload/,
    );
    expect(processed).toHaveLength(0);

    await queue.handler([fakeJob({ tenantId: TENANT_ID, documentId: OTHER_ID })]);
    expect(processed).toEqual([{ tenantId: TENANT_ID, documentId: OTHER_ID }]);
  });

  it("pins the SPEC 14.5 retry policy: 5 retries, exponential, dead-letter", () => {
    const queue = defineQueue({
      name: QUEUES.webhook,
      payload: webhookPayloadSchema,
      concurrency: 8,
      process: async () => {},
    });
    expect(queue.queueOptions.retryLimit).toBe(5);
    expect(queue.queueOptions.retryBackoff).toBe(true);
    expect(queue.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
    expect(queue.workOptions.localConcurrency).toBe(8);
  });
});

describe("queueRegistry", () => {
  it("registers the dead-letter queue first (createQueue validates deadLetter targets)", () => {
    expect(queueRegistry[0]?.name).toBe(DEAD_LETTER_QUEUE);
  });

  it("covers the SPEC 14.5 job classes + the §11.5 allowance sweep with the mandated concurrency", () => {
    const byName = new Map(
      queueRegistry.map((q) => [q.name, q.workOptions.localConcurrency ?? 1]),
    );
    expect(byName.get(QUEUES.ingest)).toBe(2);
    expect(byName.get(QUEUES.sync)).toBe(2);
    expect(byName.get(QUEUES.webhook)).toBe(8);
    expect(byName.get(QUEUES.analysis)).toBe(4);
    expect(byName.get(QUEUES.rollup)).toBe(1);
    expect(byName.get(QUEUES.allowance)).toBe(1); // SPEC §11.5 monthly allowance
    expect(byName.get(QUEUES.retention)).toBe(1); // SPEC §14.6 nightly retention
    expect(byName.get(QUEUES.faqSuggestion)).toBe(1); // SPEC §16.6 nightly FAQ flywheel
    // Every registered queue has a unique name (no shadowing); the map size
    // therefore equals the registry length. Derived (not hardcoded) so a new
    // job class can't silently break this on a concurrent add.
    expect(byName.size).toBe(queueRegistry.length);
  });

  it("never dead-letters the dead-letter queue onward (no cycles)", () => {
    const dlq = queueRegistry[0];
    expect(dlq?.queueOptions.retryLimit).toBe(0);
    expect(dlq?.queueOptions.deadLetter).toBeUndefined();
  });
});
