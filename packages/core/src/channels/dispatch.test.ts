/**
 * DB-backed dispatcher tests (§11.1). Run against the dev `chaty` database
 * (DATABASE_URL, RLS-bound chaty_app) with a throwaway tenant, cleaned up via
 * the tenants FK cascade — same pattern as the products/billing service tests.
 * The agent is a FAKE runner (no @chaty/agent, no model): we assert the
 * dispatcher's binding, credit, and persistence behavior, not the model.
 */
import { closePools, conversations, getAppDb, orders, tenants, withTenant } from "@chaty/db";
import { confirmOrder, createProduct, previewOrder, type ConfirmOrderResult } from "@chaty/core";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzleOperators } from "../products/operators";
import { dispatchInbound } from "./dispatch";
import { getChannelPendingOrder } from "./store";
import * as store from "./store";
import type {
  ChannelAgentRunInput,
  ChannelAgentRunner,
  ChannelConnection,
  ChannelTenant,
  NormalizedInbound,
} from "./types";

const db = getAppDb();
const createdTenantIds: string[] = [];

async function makeTenant(creditBalance: number, agentPaused = false): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Channel Dispatch Test",
      slug: `chan-disp-${suffix}`,
      publicKey: `pk_test_chan_${suffix}`,
      creditBalance,
      agentPaused,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

function tenantView(id: string, agentPaused = false): ChannelTenant {
  return { id, name: "Channel Dispatch Test", agentPaused, litellmKey: null, settings: {} };
}

function connectionView(tenantId: string): ChannelConnection {
  return {
    id: randomUUID(),
    tenantId,
    platform: "telegram",
    externalRef: "testbot",
    status: "active",
    credentials: { botToken: "x" },
  };
}

const inbound: NormalizedInbound = { externalUserId: "tg-777", text: "do you deliver to Batumi?", displayName: "Nino" };

/** A deterministic fake agent runner — records calls and returns a fixed reply. */
function fakeRunner(reply = "Yes, we deliver to Batumi."): ChannelAgentRunner & { calls: unknown[] } {
  const calls: unknown[] = [];
  const fn = (async (input) => {
    calls.push(input);
    return { text: reply, handoff: false, usage: { inputTokens: 10, outputTokens: 5 }, toolCalls: [] };
  }) as ChannelAgentRunner & { calls: unknown[] };
  fn.calls = calls;
  return fn;
}

async function balanceOf(tenantId: string): Promise<number> {
  const { eq } = drizzleOperators();
  const rows = await db.select({ b: tenants.creditBalance }).from(tenants).where(eq(tenants.id, tenantId));
  return rows[0]?.b ?? -1;
}

async function messageCount(tenantId: string, conversationId: string, role: string): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.query.messages.findMany({
      columns: { id: true },
      where: (m, { and, eq }) => and(eq(m.conversationId, conversationId), eq(m.role, role)),
    });
    return rows.length;
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("dispatchInbound — happy path", () => {
  let tenantId: string;
  beforeEach(async () => {
    tenantId = await makeTenant(5);
  });

  it("binds a channel conversation, charges 1 credit, persists both messages, returns the reply", async () => {
    const runner = fakeRunner();
    const res = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: connectionView(tenantId),
      inbound,
      runAgent: runner,
    });
    expect(res.status).toBe("replied");
    if (res.status !== "replied") throw new Error("unreachable");
    expect(res.text).toBe("Yes, we deliver to Batumi.");
    expect(runner.calls.length).toBe(1);
    expect(await balanceOf(tenantId)).toBe(4); // 5 → 4

    // conversation is on the telegram channel; one user + one assistant message.
    const convo = await withTenant(tenantId, async (tx) =>
      tx.query.conversations.findFirst({
        columns: { id: true, channel: true },
        where: (c, { eq }) => eq(c.id, res.conversationId),
      }),
    );
    expect(convo?.channel).toBe("telegram");
    expect(await messageCount(tenantId, res.conversationId, "user")).toBe(1);
    expect(await messageCount(tenantId, res.conversationId, "assistant")).toBe(1);

    // The runner received history WITHOUT the current message duplicated.
    const call = runner.calls[0] as { history: unknown[]; message: string };
    expect(call.history).toEqual([]);
    expect(call.message).toBe(inbound.text);
  });

  it("reuses the same conversation for a returning sender", async () => {
    const runner = fakeRunner();
    const conn = connectionView(tenantId);
    const first = await dispatchInbound({ tenant: tenantView(tenantId), connection: conn, inbound, runAgent: runner });
    const second = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: conn,
      inbound: { ...inbound, text: "and to Kutaisi?" },
      runAgent: runner,
    });
    expect(first.conversationId).toBe(second.conversationId);
    // Second turn's history now carries the first turn's user+assistant lines.
    const secondCall = runner.calls[1] as { history: unknown[] };
    expect(secondCall.history.length).toBe(2);
  });
});

describe("dispatchInbound — gates (no charge, message never lost)", () => {
  it("agent_paused → skipped, persisted, agent not called, no charge", async () => {
    const tenantId = await makeTenant(5, true);
    const runner = fakeRunner();
    const res = await dispatchInbound({
      tenant: tenantView(tenantId, true),
      connection: connectionView(tenantId),
      inbound,
      runAgent: runner,
    });
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") throw new Error("unreachable");
    expect(res.reason).toBe("agent_paused");
    expect(runner.calls.length).toBe(0);
    expect(await balanceOf(tenantId)).toBe(5);
    expect(await messageCount(tenantId, res.conversationId, "user")).toBe(1);
  });

  it("zero balance → skipped(no_credits), persisted, agent not called", async () => {
    const tenantId = await makeTenant(0);
    const runner = fakeRunner();
    const res = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: connectionView(tenantId),
      inbound,
      runAgent: runner,
    });
    expect(res.status).toBe("skipped");
    if (res.status !== "skipped") throw new Error("unreachable");
    expect(res.reason).toBe("no_credits");
    expect(runner.calls.length).toBe(0);
    expect(await balanceOf(tenantId)).toBe(0);
    expect(await messageCount(tenantId, res.conversationId, "user")).toBe(1);
  });

  it("human takeover (status != 'ai') → queued, no agent, no charge", async () => {
    const tenantId = await makeTenant(5);
    const conn = connectionView(tenantId);
    const runner = fakeRunner();
    // First inbound creates the conversation.
    const first = await dispatchInbound({ tenant: tenantView(tenantId), connection: conn, inbound, runAgent: runner });
    // A human takes over.
    await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      await tx.update(conversations).set({ status: "human" }).where(eq(conversations.id, first.conversationId));
    });
    const balanceBefore = await balanceOf(tenantId);
    const second = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: conn,
      inbound: { ...inbound, text: "hello?" },
      runAgent: runner,
    });
    expect(second.status).toBe("queued");
    expect(runner.calls.length).toBe(1); // only the first turn ran the agent
    expect(await balanceOf(tenantId)).toBe(balanceBefore); // no extra charge
  });
});

describe("dispatchInbound — model failure refunds the reservation", () => {
  it("refunds the credit and rethrows when the agent throws", async () => {
    const tenantId = await makeTenant(3);
    const boom: ChannelAgentRunner = async () => {
      throw new Error("model exploded");
    };
    await expect(
      dispatchInbound({ tenant: tenantView(tenantId), connection: connectionView(tenantId), inbound, runAgent: boom }),
    ).rejects.toThrow("model exploded");
    // Reserved -1 then refunded +1 → net 0.
    expect(await balanceOf(tenantId)).toBe(3);
  });

  it("refunds when a post-reservation DB read throws BEFORE the model call (credit-leak fix)", async () => {
    // Regression: reserveChannelCredit already committed the -1 charge; a failure
    // in the history/pending-order reads or the inbound persist (all now inside
    // the refund-compensated try) must not leak the credit. Spy the history read
    // to throw — a stand-in for any post-reservation DB hiccup on the channel path.
    const tenantId = await makeTenant(3);
    const runner = fakeRunner();
    const spy = vi
      .spyOn(store, "getChannelHistory")
      .mockRejectedValueOnce(new Error("history read failed"));
    try {
      await expect(
        dispatchInbound({
          tenant: tenantView(tenantId),
          connection: connectionView(tenantId),
          inbound,
          runAgent: runner,
        }),
      ).rejects.toThrow("history read failed");
    } finally {
      spy.mockRestore();
    }
    // The agent never ran, and the reserved credit was refunded (net 0 → 3).
    expect(runner.calls.length).toBe(0);
    expect(await balanceOf(tenantId)).toBe(3);
  });
});

describe("dispatchInbound — ask_team escalation (§16)", () => {
  it("refunds the credit, persists no assistant message, returns ask_team + the question", async () => {
    const tenantId = await makeTenant(5);
    // An agent turn that escalated instead of replying: empty text + askTeam set.
    const askRunner: ChannelAgentRunner = async () => ({
      text: "",
      handoff: false,
      usage: { inputTokens: 4, outputTokens: 0 },
      toolCalls: [],
      askTeam: { question: "Do corporate orders get gift wrapping?" },
    });
    const res = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: connectionView(tenantId),
      inbound,
      runAgent: askRunner,
    });

    expect(res.status).toBe("ask_team");
    if (res.status !== "ask_team") throw new Error("unreachable");
    expect(res.askTeam?.question).toBe("Do corporate orders get gift wrapping?");
    // Reserved -1 then refunded +1 → balance unchanged (an escalation costs no credit).
    expect(await balanceOf(tenantId)).toBe(5);
    // The inbound is persisted (never lost); the (empty) assistant reply is NOT.
    expect(await messageCount(tenantId, res.conversationId, "user")).toBe(1);
    expect(await messageCount(tenantId, res.conversationId, "assistant")).toBe(0);
  });

  it("an empty draft (no askTeam) is also treated as no-reply: refunded, nothing persisted", async () => {
    const tenantId = await makeTenant(5);
    const emptyRunner: ChannelAgentRunner = async () => ({
      text: "   ",
      handoff: false,
      usage: { inputTokens: 1, outputTokens: 0 },
      toolCalls: [],
    });
    const res = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: connectionView(tenantId),
      inbound,
      runAgent: emptyRunner,
    });
    expect(res.status).toBe("ask_team");
    if (res.status !== "ask_team") throw new Error("unreachable");
    expect(res.askTeam).toBeUndefined(); // no question to post
    expect(await balanceOf(tenantId)).toBe(5); // refunded
    expect(await messageCount(tenantId, res.conversationId, "assistant")).toBe(0);
  });
});

describe("dispatchInbound — two-phase order threading (§11.3)", () => {
  it("threads a previewed order across turns: 'yes' → PLACED (server-priced) → replay rejected", async () => {
    const tenantId = await makeTenant(5);
    // A single-variant product so previewOrder can price it server-side.
    const product = await createProduct(tenantId, {
      name: "Batumi Tee",
      variants: [{ price: "12.00", stockStatus: "in_stock" }],
    });
    const conn = connectionView(tenantId);
    const orderInbound: NormalizedInbound = { externalUserId: "tg-order-1", text: "I want 2 tees", displayName: "Nino" };

    // The runner emulates the agent's two-phase order tools against the REAL order
    // services. Turn 1 previews (server-priced). Turn 2 confirms using the token
    // the DISPATCHER threaded back in as input.pendingOrder — the exact seam under
    // test (without threading, create_order/confirmOrder never sees a token → the
    // customer's "yes" cannot place the order).
    let confirmResult: ConfirmOrderResult | undefined;
    const calls: ChannelAgentRunInput[] = [];
    const runner: ChannelAgentRunner = async (input) => {
      calls.push(input);
      if (input.pendingOrder) {
        confirmResult = await confirmOrder(input.tenant.id, input.conversation.id, input.pendingOrder.token);
        return { text: "Order placed — thank you!", handoff: false, usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [] };
      }
      const preview = await previewOrder(input.tenant.id, input.conversation.id, {
        items: [{ productId: product.id, qty: 2 }],
        contact: { name: "Nino", address: "1 Rustaveli" },
      });
      if (!preview.ok) throw new Error("preview failed");
      return {
        text: `That's ${preview.total} ${preview.currency}. Confirm?`,
        handoff: false,
        usage: { inputTokens: 1, outputTokens: 1 },
        toolCalls: [],
        pendingOrder: {
          token: preview.confirmationToken,
          summary: `2× Batumi Tee = ${preview.total} ${preview.currency}`,
          expiresAt: Math.floor(Date.now() / 1000) + 900,
        },
      };
    };

    // Turn 1: preview minted and persisted onto the assistant message.
    const turn1 = await dispatchInbound({ tenant: tenantView(tenantId), connection: conn, inbound: orderInbound, runAgent: runner });
    expect(turn1.status).toBe("replied");
    const persisted = await getChannelPendingOrder(tenantId, turn1.conversationId);
    expect(persisted).toBeDefined();

    // Turn 2: customer says "yes" → the dispatcher re-surfaces the pending order,
    // threads it into the runner, confirmOrder consumes the token → order PLACED.
    const turn2 = await dispatchInbound({
      tenant: tenantView(tenantId),
      connection: conn,
      inbound: { ...orderInbound, text: "yes" },
      runAgent: runner,
    });
    expect(turn2.status).toBe("replied");
    expect(turn2.conversationId).toBe(turn1.conversationId);
    // The runner actually received the threaded token on turn 2 (the fix).
    expect(calls[1]?.pendingOrder?.token).toBe(persisted!.token);
    // Order PLACED, server-priced: 2 × 12.00 = 24.00 (never the model's arithmetic).
    expect(confirmResult?.ok).toBe(true);
    if (confirmResult?.ok) expect(confirmResult.total).toBe("24.00");
    const orderRows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators(tx);
      return tx.select().from(orders).where(eq(orders.tenantId, tenantId));
    });
    expect(orderRows).toHaveLength(1);
    expect(orderRows[0]!.total).toBe("24.00");

    // The consumed preview stops surfacing (turn-2 assistant carried no pending order).
    expect(await getChannelPendingOrder(tenantId, turn2.conversationId)).toBeUndefined();

    // Replay: the SAME token cannot place a second order (single-use consume).
    const replay = await confirmOrder(tenantId, turn1.conversationId, persisted!.token);
    expect(replay).toEqual({ ok: false, reason: "already_used" });

    // Exactly one credit was charged per turn (2 turns → 5 - 2 = 3).
    expect(await balanceOf(tenantId)).toBe(3);
  });
});
