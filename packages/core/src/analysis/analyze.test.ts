/**
 * DB-backed analyzeConversation tests (SPEC §11.4). Throwaway tenant, cleaned
 * up via the tenants FK cascade. The analyzer is injected (a call-counting
 * stub) so these assert the STORAGE + skip + idempotency semantics without any
 * model — the model wiring itself lives in the worker.
 */
import {
  closePools,
  conversations,
  getAppDb,
  messages,
  products,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { analyzeConversation } from "./analyze";
import type { AnalysisFields, ConversationAnalyzer } from "./types";

const db = getAppDb();
const createdTenantIds: string[] = [];
let tenantId: string;
let widgetConvId: string;
let playgroundConvId: string;
let emptyConvId: string;

/** An analyzer that returns fixed fields and counts how often it ran. */
function countingAnalyzer(fields: AnalysisFields): ConversationAnalyzer & { calls: () => number } {
  let calls = 0;
  return {
    analyze: async () => {
      calls++;
      return fields;
    },
    calls: () => calls,
  };
}

const FIELDS: AnalysisFields = {
  summary: "Customer asked the price of the boots.",
  intent: "pricing",
  sentiment: "neutral",
};

beforeAll(async () => {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Analysis Test",
      slug: `analysis-${suffix}`,
      publicKey: `pk_test_analysis_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = t!.id;
  createdTenantIds.push(tenantId);

  await withTenant(tenantId, async (tx) => {
    await tx.insert(products).values({
      tenantId,
      name: "Ridgeline Hiking Boots",
      currency: "usd",
      active: true,
    });

    const [w] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "widget", status: "closed" })
      .returning({ id: conversations.id });
    widgetConvId = w!.id;
    await tx.insert(messages).values([
      { tenantId, conversationId: widgetConvId, role: "user", content: "how much are the Ridgeline Hiking Boots?" },
      { tenantId, conversationId: widgetConvId, role: "assistant", content: "They are 199 USD." },
    ]);

    const [p] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "playground", status: "closed" })
      .returning({ id: conversations.id });
    playgroundConvId = p!.id;
    await tx.insert(messages).values({
      tenantId,
      conversationId: playgroundConvId,
      role: "user",
      content: "playground question",
      isPlayground: true,
    });

    const [e] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "widget", status: "closed" })
      .returning({ id: conversations.id });
    emptyConvId = e!.id;
  });
});

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

async function loadConvo(id: string) {
  return withTenant(tenantId, async (tx) =>
    tx.query.conversations.findFirst({
      columns: {
        summary: true,
        intent: true,
        sentiment: true,
        productsMentioned: true,
        analyzedAt: true,
      },
      where: (c, { and, eq }) => and(eq(c.id, id), eq(c.tenantId, tenantId)),
    }),
  );
}

describe("analyzeConversation", () => {
  it("stores summary/intent/sentiment and GROUNDED products_mentioned", async () => {
    const analyzer = countingAnalyzer(FIELDS);
    const outcome = await analyzeConversation(tenantId, widgetConvId, { analyzer });

    expect(outcome.status).toBe("analyzed");
    expect(analyzer.calls()).toBe(1);
    expect(outcome.analysis?.productsMentioned).toEqual([
      { productId: expect.any(String), name: "Ridgeline Hiking Boots" },
    ]);

    const row = await loadConvo(widgetConvId);
    expect(row?.summary).toBe(FIELDS.summary);
    expect(row?.intent).toBe("pricing");
    expect(row?.sentiment).toBe("neutral");
    expect(row?.analyzedAt).toBeTruthy();
    expect(row?.productsMentioned).toEqual([
      { productId: expect.any(String), name: "Ridgeline Hiking Boots" },
    ]);
  });

  it("is idempotent: a second run on an unchanged thread skips and does NOT call the model", async () => {
    const analyzer = countingAnalyzer(FIELDS);
    const outcome = await analyzeConversation(tenantId, widgetConvId, { analyzer });
    expect(outcome.status).toBe("skipped_unchanged");
    expect(analyzer.calls()).toBe(0);
  });

  it("re-analyzes once a newer customer message arrives", async () => {
    await withTenant(tenantId, async (tx) => {
      await tx.insert(messages).values({
        tenantId,
        conversationId: widgetConvId,
        role: "user",
        content: "actually, do you have them in size 44?",
      });
    });
    const analyzer = countingAnalyzer({ ...FIELDS, intent: "product_inquiry" });
    const outcome = await analyzeConversation(tenantId, widgetConvId, { analyzer });
    expect(outcome.status).toBe("analyzed");
    expect(analyzer.calls()).toBe(1);

    const row = await loadConvo(widgetConvId);
    expect(row?.intent).toBe("product_inquiry");
  });

  it("skips a playground conversation (§14.2)", async () => {
    const analyzer = countingAnalyzer(FIELDS);
    const outcome = await analyzeConversation(tenantId, playgroundConvId, { analyzer });
    expect(outcome.status).toBe("skipped_playground");
    expect(analyzer.calls()).toBe(0);
  });

  it("skips an empty conversation", async () => {
    const analyzer = countingAnalyzer(FIELDS);
    const outcome = await analyzeConversation(tenantId, emptyConvId, { analyzer });
    expect(outcome.status).toBe("skipped_empty");
    expect(analyzer.calls()).toBe(0);
  });

  it("skips a missing/foreign conversation", async () => {
    const analyzer = countingAnalyzer(FIELDS);
    const outcome = await analyzeConversation(tenantId, randomUUID(), { analyzer });
    expect(outcome.status).toBe("skipped_missing");
    expect(analyzer.calls()).toBe(0);
  });
});
