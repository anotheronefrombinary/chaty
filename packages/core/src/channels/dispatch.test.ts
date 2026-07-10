/**
 * DB-backed dispatcher tests (§11.1). Run against the dev `chaty` database
 * (DATABASE_URL, RLS-bound chaty_app) with a throwaway tenant, cleaned up via
 * the tenants FK cascade — same pattern as the products/billing service tests.
 * The agent is a FAKE runner (no @chaty/agent, no model): we assert the
 * dispatcher's binding, credit, and persistence behavior, not the model.
 */
import { closePools, conversations, getAppDb, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { dispatchInbound } from "./dispatch";
import type { ChannelAgentRunner, ChannelConnection, ChannelTenant, NormalizedInbound } from "./types";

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
});
