/**
 * §14.7 spend-anomaly detection + owner Telegram push. Throwaway tenant, scoped
 * detection, injected fake Telegram client (no live bot).
 */
import {
  closePools,
  conversations,
  getAppDb,
  messages,
  notificationRoutes,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import type { TelegramApi, TelegramCallResult } from "../notify/telegram";
import {
  detectSpendAnomalies,
  pushSpendAnomalies,
  spendAnomalyMessage,
  type SpendAnomaly,
} from "./anomaly";

const db = getAppDb();
const createdTenantIds: string[] = [];
let tenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Anomaly Test Co",
      slug: `bill-anom-${suffix}`,
      publicKey: `pk_test_anom_${suffix}`,
      creditBalance: 100,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  tenantId = t!.id;
  createdTenantIds.push(tenantId);

  const now = Date.now();
  const dayMs = 86_400_000;
  await withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "widget", status: "ai" })
      .returning({ id: conversations.id });
    const conversationId = c!.id;
    await tx.insert(messages).values([
      // today: a big spike
      { tenantId, conversationId, role: "assistant", content: "spike", costUsd: "5.000000", createdAt: new Date(now) },
      // trailing baseline: ~0.10/day → mean 0.10, so 5.0 > 5×0.10
      { tenantId, conversationId, role: "assistant", content: "x", costUsd: "0.100000", createdAt: new Date(now - dayMs) },
      { tenantId, conversationId, role: "assistant", content: "y", costUsd: "0.100000", createdAt: new Date(now - 2 * dayMs) },
      { tenantId, conversationId, role: "assistant", content: "z", costUsd: "0.100000", createdAt: new Date(now - 3 * dayMs) },
    ]);
    await tx.insert(notificationRoutes).values({
      tenantId,
      event: "low_credits",
      channel: "telegram",
      target: { chat_id: "998877" },
    });
  });
});

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

function fakeTelegram(sent: Array<{ chatId: string | number; text: string }>): TelegramApi {
  const ok: TelegramCallResult = { ok: true, messageId: 1 };
  return {
    async sendMessage(params) {
      sent.push({ chatId: params.chatId, text: params.text });
      return ok;
    },
    async answerCallbackQuery() {
      return ok;
    },
    async editMessageReplyMarkup() {
      return ok;
    },
  };
}

describe("spendAnomalyMessage (pure)", () => {
  it("renders the tenant, ratio, and both figures", () => {
    const a: SpendAnomaly = {
      tenantId: "t",
      tenantName: "Acme",
      todayCostUsd: 5,
      trailingMeanUsd: 0.1,
      ratio: 50,
    };
    const msg = spendAnomalyMessage(a);
    expect(msg).toContain("Acme");
    expect(msg).toContain("50.0×");
    expect(msg).toContain("$5.00");
  });
});

describe("detectSpendAnomalies + pushSpendAnomalies (DB)", () => {
  it("flags the 5× spike and pushes it to the tenant's telegram route", async () => {
    const anomalies = await detectSpendAnomalies({ tenantIds: [tenantId] });
    const mine = anomalies.find((a) => a.tenantId === tenantId);
    expect(mine).toBeDefined();
    expect(mine!.todayCostUsd).toBeCloseTo(5, 6);
    expect(mine!.ratio).toBeGreaterThan(5);

    const sent: Array<{ chatId: string | number; text: string }> = [];
    const result = await pushSpendAnomalies([mine!], { telegram: fakeTelegram(sent) });
    expect(result.configured).toBe(true);
    expect(result.delivered).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.chatId).toBe("998877");
    expect(sent[0]!.text).toContain("Anomaly Test Co");
  });

  it("no-ops cleanly when the bot token is unset (telegram=null)", async () => {
    const result = await pushSpendAnomalies(
      [{ tenantId, tenantName: "Anomaly Test Co", todayCostUsd: 5, trailingMeanUsd: 0.1, ratio: 50 }],
      { telegram: null },
    );
    expect(result.configured).toBe(false);
    expect(result.delivered).toBe(0);
  });
});
