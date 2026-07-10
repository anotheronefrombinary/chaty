/**
 * DB-backed analysis-rollup tests (SPEC §11.4 dashboard: leads captured /
 * unhappy conversations / intents). Throwaway tenant; conversations are seeded
 * with the analysis fields the idle job would have written.
 */
import { closePools, conversations, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { getAnalysisAnalytics } from "./analytics";

const db = getAppDb();
const createdTenantIds: string[] = [];
let tenantId: string;

const now = new Date();
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

beforeAll(async () => {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Analytics Test",
      slug: `analytics-${suffix}`,
      publicKey: `pk_test_analytics_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = t!.id;
  createdTenantIds.push(tenantId);

  await withTenant(tenantId, async (tx) => {
    await tx.insert(conversations).values([
      // #1 lead (pricing) + unhappy (negative), mentions Mug
      {
        tenantId, channel: "widget", status: "closed",
        intent: "pricing", sentiment: "negative", summary: "s1",
        productsMentioned: [{ productId: randomUUID(), name: "Mug" }],
        analyzedAt: now, createdAt: daysAgo(1),
      },
      // #2 lead (product_inquiry), neutral, mentions Mug + Boots
      {
        tenantId, channel: "widget", status: "closed",
        intent: "product_inquiry", sentiment: "neutral", summary: "s2",
        productsMentioned: [{ productId: randomUUID(), name: "Mug" }, { productId: randomUUID(), name: "Boots" }],
        analyzedAt: now, createdAt: daysAgo(2),
      },
      // #3 not a lead (support), positive
      {
        tenantId, channel: "widget", status: "closed",
        intent: "support", sentiment: "positive", summary: "s3",
        productsMentioned: [], analyzedAt: now, createdAt: daysAgo(3),
      },
      // #4 not a lead (delivery), neutral
      {
        tenantId, channel: "widget", status: "closed",
        intent: "delivery", sentiment: "neutral", summary: "s4",
        productsMentioned: [], analyzedAt: now, createdAt: daysAgo(4),
      },
      // #5 playground — EXCLUDED
      {
        tenantId, channel: "playground", status: "closed",
        intent: "pricing", sentiment: "negative", summary: "s5",
        productsMentioned: [{ productId: randomUUID(), name: "Mug" }],
        analyzedAt: now, createdAt: daysAgo(1),
      },
      // #6 not analyzed — EXCLUDED
      {
        tenantId, channel: "widget", status: "closed",
        intent: "pricing", createdAt: daysAgo(1),
      },
      // #7 outside the 30-day window — EXCLUDED at default, INCLUDED at 90d
      {
        tenantId, channel: "widget", status: "closed",
        intent: "complaint", sentiment: "negative", summary: "s7",
        productsMentioned: [], analyzedAt: now, createdAt: daysAgo(60),
      },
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

describe("getAnalysisAnalytics (default 30-day window)", () => {
  it("rolls up leads, unhappy, sentiment, intents and top products", async () => {
    const a = await getAnalysisAnalytics(tenantId);

    expect(a.windowDays).toBe(30);
    expect(a.analyzedConversations).toBe(4); // #1-4; playground/unanalyzed/old excluded
    expect(a.leadsCaptured).toBe(2); // pricing + product_inquiry
    expect(a.unhappyConversations).toBe(1); // only #1 negative in-window

    expect(a.sentiment).toEqual({ positive: 1, neutral: 2, negative: 1 });

    // all count 1 → ordered by intent asc
    expect(a.intents).toEqual([
      { intent: "delivery", count: 1 },
      { intent: "pricing", count: 1 },
      { intent: "product_inquiry", count: 1 },
      { intent: "support", count: 1 },
    ]);

    expect(a.topProducts).toEqual([
      { name: "Mug", count: 2 },
      { name: "Boots", count: 1 },
    ]);
  });
});

describe("getAnalysisAnalytics (custom window)", () => {
  it("includes the 60-day-old conversation at days=90 and clamps out-of-range days", async () => {
    const a = await getAnalysisAnalytics(tenantId, { days: 90 });
    expect(a.analyzedConversations).toBe(5); // + the complaint from 60 days ago
    expect(a.unhappyConversations).toBe(2); // #1 + #7

    const clamped = await getAnalysisAnalytics(tenantId, { days: 100_000 });
    expect(clamped.windowDays).toBe(365);
  });
});
