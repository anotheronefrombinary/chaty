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
  tenantDaily,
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

  it("reads the trailing baseline from RECONCILED tenant_daily, preferring it over messages", async () => {
    // The regression the finding is about: the anomaly alarm went silent because
    // messages.cost_usd was never populated. Prove the repointed reader fires off
    // the reconciled tenant_daily rollup — and PREFERS it over the raw messages
    // sum when both exist for a day. Old (messages-only) code would see an
    // inflated trailing mean here and return [] (no spike).
    const suffix = randomUUID();
    const [t] = await db
      .insert(tenants)
      .values({
        name: "Reconciled Baseline Co",
        slug: `bill-anom-td-${suffix}`,
        publicKey: `pk_test_anom_td_${suffix}`,
        creditBalance: 100,
        settings: { currency: "usd" },
      })
      .returning({ id: tenants.id });
    const t2 = t!.id;
    createdTenantIds.push(t2);

    const refDay = new Date().toISOString().slice(0, 10); // today, UTC
    const baseMs = Date.parse(`${refDay}T00:00:00Z`);
    const dayStr = (offsetDays: number) =>
      new Date(baseMs - offsetDays * 86_400_000).toISOString().slice(0, 10);

    await withTenant(t2, async (tx) => {
      const [c] = await tx
        .insert(conversations)
        .values({ tenantId: t2, channel: "widget", status: "ai" })
        .returning({ id: conversations.id });
      const conversationId = c!.id;

      // 5 trailing days: reconciled tenant_daily says $0.10/day (mean 0.10) —
      // but the raw messages on the SAME days say a bogus $8.00/day. The reader
      // must prefer the reconciled 0.10, so mean_prev = 0.10, not 8.00.
      const tdRows = [];
      const msgRows = [];
      for (let o = 1; o <= 5; o++) {
        tdRows.push({ tenantId: t2, day: dayStr(o), replies: 5, costUsd: "0.100000" });
        msgRows.push({
          tenantId: t2,
          conversationId,
          role: "assistant",
          content: `trailing ${o}`,
          costUsd: "8.000000",
          createdAt: new Date(baseMs - o * 86_400_000 + 12 * 3_600_000),
        });
      }
      await tx.insert(tenantDaily).values(tdRows);
      await tx.insert(messages).values(msgRows);

      // Today (not yet reconciled → no tenant_daily row): a $3.00 spike, sourced
      // from the granular messages.cost_usd (the reply-path estimate).
      await tx.insert(messages).values({
        tenantId: t2,
        conversationId,
        role: "assistant",
        content: "spike",
        costUsd: "3.000000",
        createdAt: new Date(baseMs + 12 * 3_600_000),
      });
    });

    const anomalies = await detectSpendAnomalies({ tenantIds: [t2], day: refDay });
    const mine = anomalies.find((a) => a.tenantId === t2);
    expect(mine).toBeDefined();
    // trailing mean is the reconciled 0.10 (NOT the 8.00 raw messages) → preference proven
    expect(mine!.trailingMeanUsd).toBeCloseTo(0.1, 6);
    // today's spike comes from messages (unreconciled day)
    expect(mine!.todayCostUsd).toBeCloseTo(3, 6);
    expect(mine!.ratio).toBeCloseTo(30, 1);
  });
});
