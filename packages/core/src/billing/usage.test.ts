/**
 * DB-backed usage tests (SPEC §6/§14.7). Throwaway tenant, own messages +
 * ledger, cleaned up via the tenants FK cascade.
 */
import {
  closePools,
  conversations,
  creditLedger,
  getAppDb,
  messages,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { getUsage, recordUsageRollup } from "./usage";

const db = getAppDb();
const createdTenantIds: string[] = [];
let tenantId: string;
const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Billing Usage Test",
      slug: `bill-usage-${suffix}`,
      publicKey: `pk_test_bill_usage_${suffix}`,
      creditBalance: 1499,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = t!.id;
  createdTenantIds.push(tenantId);

  await withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "widget", status: "ai" })
      .returning({ id: conversations.id });
    const conversationId = c!.id;

    await tx.insert(messages).values([
      // 3 real assistant replies today (counted), with token/cost telemetry.
      { tenantId, conversationId, role: "assistant", content: "Sure!", inputTokens: 100, outputTokens: 40, costUsd: "0.001200" },
      { tenantId, conversationId, role: "assistant", content: "Yes.", inputTokens: 120, outputTokens: 50, costUsd: "0.001500" },
      { tenantId, conversationId, role: "assistant", content: "Ok.", inputTokens: 90, outputTokens: 30, costUsd: "0.001000" },
      // 1 playground assistant reply — MUST be excluded from client counts.
      { tenantId, conversationId, role: "assistant", content: "PG", isPlayground: true, inputTokens: 999, outputTokens: 999, costUsd: "9.000000" },
      // customer questions — 'do you deliver?' twice → top question.
      { tenantId, conversationId, role: "user", content: "do you deliver?" },
      { tenantId, conversationId, role: "user", content: "do you deliver?" },
      { tenantId, conversationId, role: "user", content: "opening hours?" },
      // a playground user message — excluded from top questions.
      { tenantId, conversationId, role: "user", content: "playground only", isPlayground: true },
    ]);

    await tx.insert(creditLedger).values([
      { tenantId, delta: 500, reason: "purchase", ref: `cs_${randomUUID()}` },
      { tenantId, delta: 2000, reason: "purchase", ref: `cs_${randomUUID()}` },
      { tenantId, delta: -1, reason: "ai_reply", ref: randomUUID() },
      { tenantId, delta: -1, reason: "ai_reply", ref: randomUUID() },
      { tenantId, delta: -1, reason: "ai_reply", ref: randomUUID() },
    ]);
  });
});

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("getUsage (§6 shape)", () => {
  it("returns balance, a 30-day replies chart, lifetime credits, and top questions", async () => {
    const usage = await getUsage(tenantId);

    expect(usage.balance).toBe(1499);

    expect(usage.repliesByDay).toHaveLength(30);
    const last = usage.repliesByDay.at(-1)!;
    expect(last.day).toBe(today);
    expect(last.replies).toBe(3); // playground reply excluded
    // chart is oldest→newest and zero-filled
    expect(usage.repliesByDay[0]!.replies).toBe(0);

    expect(usage.creditsPurchased).toBe(2500);
    expect(usage.creditsUsed).toBe(3);

    const deliver = usage.topQuestions.find((q) => q.question === "do you deliver?");
    expect(deliver?.count).toBe(2);
    // playground user message must not appear
    expect(usage.topQuestions.some((q) => q.question === "playground only")).toBe(false);
  });
});

describe("recordUsageRollup (§14.7 daily shape)", () => {
  it("aggregates today's messages + ledger, excluding playground", async () => {
    const rollup = await recordUsageRollup(tenantId, today);
    expect(rollup.tenantId).toBe(tenantId);
    expect(rollup.day).toBe(today);
    expect(rollup.replies).toBe(3);
    expect(rollup.inputTokens).toBe(310); // 100+120+90 (playground 999 excluded)
    expect(rollup.outputTokens).toBe(120); // 40+50+30
    expect(Number(rollup.costUsd)).toBeCloseTo(0.0037, 6); // playground 9.0 excluded
    expect(rollup.creditsUsed).toBe(3);
    expect(rollup.creditsPurchased).toBe(2500);
  });
});
