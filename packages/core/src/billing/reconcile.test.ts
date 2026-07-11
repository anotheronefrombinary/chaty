/**
 * §5.6/§14.7 reconciliation leg-2 + tenant_daily writer. Throwaway tenant; the
 * LiteLLM spend source is injected so no proxy is needed. Scoped to the test
 * tenant so the cross-tenant upsert never touches other rows.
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
import { ancillaryCostRatio, previousUtcDay, reconcileTenantDaily } from "./reconcile";

const db = getAppDb();
const createdTenantIds: string[] = [];
let tenantId: string;
const DAY = "2027-05-10";

beforeAll(async () => {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Reconcile Test",
      slug: `bill-recon-${suffix}`,
      publicKey: `pk_test_recon_${suffix}`,
      creditBalance: 498,
      litellmKey: `sk-test-${suffix}`,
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
    const at = new Date(`${DAY}T12:00:00Z`);
    await tx.insert(messages).values([
      { tenantId, conversationId, role: "assistant", content: "a", inputTokens: 100, outputTokens: 40, costUsd: "0.001200", createdAt: at },
      { tenantId, conversationId, role: "assistant", content: "b", inputTokens: 120, outputTokens: 60, costUsd: "0.001800", createdAt: at },
      // playground reply — excluded from the per-tenant sum (§14.2/§5.6)
      { tenantId, conversationId, role: "assistant", content: "pg", isPlayground: true, inputTokens: 999, outputTokens: 999, costUsd: "9.000000", createdAt: at },
    ]);
    await tx.insert(creditLedger).values([
      { tenantId, delta: 500, reason: "purchase", ref: `cs_${randomUUID()}`, createdAt: at },
      { tenantId, delta: -1, reason: "ai_reply", ref: randomUUID(), createdAt: at },
      { tenantId, delta: -1, reason: "ai_reply", ref: randomUUID(), createdAt: at },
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

async function readTenantDaily(day: string) {
  const { sql } = drizzleOperators();
  const res = await withTenant(tenantId, (tx) =>
    tx.execute(sql`
      select replies, input_tokens, output_tokens, cost_usd, credits_used, credits_purchased
        from tenant_daily where tenant_id = ${tenantId} and day = ${day}::date`),
  );
  return res.rows[0] as
    | {
        replies: number | string;
        input_tokens: number | string;
        output_tokens: number | string;
        cost_usd: string;
        credits_used: number | string;
        credits_purchased: number | string;
      }
    | undefined;
}

describe("ancillaryCostRatio (pure)", () => {
  it("is true spend / messages cost when both are positive; null otherwise", () => {
    expect(ancillaryCostRatio(0.05, 0.01)).toBeCloseTo(5, 10);
    expect(ancillaryCostRatio(0, 0.01)).toBeNull();
    expect(ancillaryCostRatio(0.05, 0)).toBeNull();
  });
});

describe("previousUtcDay", () => {
  it("is the UTC day before now", () => {
    expect(previousUtcDay(new Date("2027-05-10T03:00:00Z"))).toBe("2027-05-09");
  });
});

describe("reconcileTenantDaily (DB, leg-2 + rollup writer)", () => {
  it("writes cost_usd from reconciled LiteLLM spend and records the ancillary ratio", async () => {
    const result = await reconcileTenantDaily({
      day: DAY,
      tenantIds: [tenantId],
      spendForTenantDay: async () => 0.05, // true spend >> messages sum (ancillary calls)
    });
    expect(result.litellmAvailable).toBe(true);
    const row = result.rows.find((r) => r.tenantId === tenantId)!;
    expect(row.source).toBe("litellm");
    expect(row.messagesCostUsd).toBe("0.003000"); // 0.0012 + 0.0018 (playground excluded)
    expect(row.litellmSpendUsd).toBe("0.050000");
    expect(row.reconciledCostUsd).toBe("0.050000");
    expect(row.ancillaryRatio).toBeCloseTo(0.05 / 0.003, 6);
    expect(row.replies).toBe(2);
    expect(row.creditsUsed).toBe(2);
    expect(row.creditsPurchased).toBe(500);

    const td = await readTenantDaily(DAY);
    expect(td).toBeDefined();
    expect(Number(td!.cost_usd)).toBeCloseTo(0.05, 6);
    expect(Number(td!.replies)).toBe(2);
    expect(Number(td!.input_tokens)).toBe(220);
    expect(Number(td!.output_tokens)).toBe(100);
    expect(Number(td!.credits_used)).toBe(2);
    expect(Number(td!.credits_purchased)).toBe(500);
  });

  it("falls back to the messages sum when spend is unavailable", async () => {
    const result = await reconcileTenantDaily({
      day: DAY,
      tenantIds: [tenantId],
      spendForTenantDay: async () => null, // unreachable / no logs
    });
    const row = result.rows.find((r) => r.tenantId === tenantId)!;
    expect(row.source).toBe("messages");
    expect(row.litellmSpendUsd).toBeNull();
    expect(row.ancillaryRatio).toBeNull();
    expect(row.reconciledCostUsd).toBe("0.003000");

    const td = await readTenantDaily(DAY);
    expect(Number(td!.cost_usd)).toBeCloseTo(0.003, 6);
  });
});
