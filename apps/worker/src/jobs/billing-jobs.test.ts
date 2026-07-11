/**
 * Wiring checks for the §5.7 expiry + §5.6/§14.7 tenant_daily jobs: payload
 * schema defaults, queue registration, and the reported crons. Pure — no DB
 * (the domain logic is tested in @chaty/core's billing suites).
 */
import { describe, expect, it } from "vitest";
import { EXPIRY_SWEEP_CRON, expiryQueue } from "./expiry.js";
import { TENANT_DAILY_CRON, tenantDailyQueue } from "./reconciliation.js";
import { queueRegistry } from "./registry.js";
import {
  DEAD_LETTER_QUEUE,
  QUEUES,
  expiryPayloadSchema,
  tenantDailyPayloadSchema,
} from "./types.js";

describe("expiry / tenant_daily payload schemas", () => {
  it("default the scheduled trigger and accept manual", () => {
    expect(expiryPayloadSchema.parse({})).toEqual({ trigger: "monthly" });
    expect(expiryPayloadSchema.parse({ trigger: "manual" })).toEqual({ trigger: "manual" });
    expect(expiryPayloadSchema.safeParse({ trigger: "weekly" }).success).toBe(false);

    expect(tenantDailyPayloadSchema.parse({})).toEqual({ trigger: "nightly" });
    expect(tenantDailyPayloadSchema.parse({ trigger: "manual" })).toEqual({ trigger: "manual" });
    expect(tenantDailyPayloadSchema.safeParse({ trigger: "hourly" }).success).toBe(false);
  });
});

describe("queue definitions", () => {
  it("are serial singletons on the shared retry policy", () => {
    for (const q of [expiryQueue, tenantDailyQueue]) {
      expect(q.workOptions.localConcurrency).toBe(1);
      expect(q.queueOptions.policy).toBe("singleton");
      expect(q.queueOptions.retryLimit).toBe(5);
      expect(q.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
    }
    expect(expiryQueue.name).toBe(QUEUES.expiry);
    expect(tenantDailyQueue.name).toBe(QUEUES.tenantDaily);
  });

  it("are registered so the worker creates the queues + workers on boot", () => {
    const names = queueRegistry.map((q) => q.name);
    expect(names).toContain(QUEUES.expiry);
    expect(names).toContain(QUEUES.tenantDaily);
  });
});

describe("reported crons (integrator registers the schedules in src/index.ts)", () => {
  it("are valid 5-field cron expressions", () => {
    expect(EXPIRY_SWEEP_CRON).toBe("30 1 1 * *"); // monthly, 1st at 01:30 UTC
    expect(TENANT_DAILY_CRON).toBe("30 3 * * *"); // nightly at 03:30 UTC
    for (const cron of [EXPIRY_SWEEP_CRON, TENANT_DAILY_CRON]) {
      expect(cron.split(" ")).toHaveLength(5);
    }
  });
});
