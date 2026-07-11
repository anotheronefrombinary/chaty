/**
 * DB-backed returning-customer memory tests (SPEC §14.3): analyzeConversation
 * writes end_users.memory_summary when a summarizer is injected AND the tenant
 * toggle is on AND the conversation belongs to an end_user — and does NOT
 * otherwise. Throwaway tenants, cleaned up via the tenants FK cascade. The
 * summarizer is the deterministic heuristic wrapped in a call counter, so these
 * assert the WRITE + toggle + rolling semantics with no model.
 */
import {
  closePools,
  conversations,
  endUsers,
  getAppDb,
  messages,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { analyzeConversation } from "./analyze";
import { heuristicMemorySummary } from "./memory";
import type { MemorySummarizer } from "./memory";
import { heuristicAnalyzer } from "./heuristic";

const db = getAppDb();
const createdTenantIds: string[] = [];

/** A summarizer that folds deterministically and counts its calls. */
function countingSummarizer(): MemorySummarizer & { calls: () => number } {
  let calls = 0;
  return {
    summarize: async (input) => {
      calls++;
      return heuristicMemorySummary(input);
    },
    calls: () => calls,
  };
}

async function makeTenant(settings: Record<string, unknown>): Promise<string> {
  const suffix = randomUUID();
  const [t] = await db
    .insert(tenants)
    .values({
      name: "Memory Test",
      slug: `memory-${suffix}`,
      publicKey: `pk_test_memory_${suffix}`,
      settings: { currency: "usd", ...settings },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(t!.id);
  return t!.id;
}

/** Create an end_user + a widget conversation + a user/assistant turn. */
async function seedConversation(
  tenantId: string,
  opts: { withEndUser: boolean; question: string; anon?: string },
): Promise<{ conversationId: string; endUserId: string | null }> {
  return withTenant(tenantId, async (tx) => {
    let endUserId: string | null = null;
    if (opts.withEndUser) {
      const [eu] = await tx
        .insert(endUsers)
        .values({ tenantId, anonId: opts.anon ?? randomUUID(), name: "Nino" })
        .returning({ id: endUsers.id });
      endUserId = eu!.id;
    }
    const [c] = await tx
      .insert(conversations)
      .values({
        tenantId,
        channel: "widget",
        status: "closed",
        ...(endUserId ? { endUserId } : {}),
      })
      .returning({ id: conversations.id });
    await tx.insert(messages).values([
      { tenantId, conversationId: c!.id, role: "user", content: opts.question },
      { tenantId, conversationId: c!.id, role: "assistant", content: "Let me connect you with the team." },
    ]);
    return { conversationId: c!.id, endUserId };
  });
}

async function loadMemory(tenantId: string, endUserId: string): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const row = await tx.query.endUsers.findFirst({
      columns: { memorySummary: true },
      where: (e, { and, eq }) => and(eq(e.id, endUserId), eq(e.tenantId, tenantId)),
    });
    return row?.memorySummary ?? null;
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("analyzeConversation — returning-customer memory (§14.3)", () => {
  let tenantOn: string;

  beforeAll(async () => {
    tenantOn = await makeTenant({});
  });

  it("writes end_users.memory_summary when toggle on + end_user + summarizer", async () => {
    const { conversationId, endUserId } = await seedConversation(tenantOn, {
      withEndUser: true,
      question: "Do you deliver to Batumi?",
    });
    const summarizer = countingSummarizer();

    const outcome = await analyzeConversation(tenantOn, conversationId, {
      analyzer: heuristicAnalyzer,
      memorySummarizer: summarizer,
    });

    expect(outcome.status).toBe("analyzed");
    expect(summarizer.calls()).toBe(1);
    const mem = await loadMemory(tenantOn, endUserId!);
    expect(mem).toBeTruthy();
    expect(mem).toContain("Batumi");
  });

  it("rolls the memory forward (prior folded as 'Earlier: …') on a later conversation", async () => {
    // A SECOND conversation for the SAME returning customer.
    const anon = randomUUID();
    const first = await seedConversation(tenantOn, {
      withEndUser: true,
      question: "Do you sell hiking boots?",
      anon,
    });
    await analyzeConversation(tenantOn, first.conversationId, {
      analyzer: heuristicAnalyzer,
      memorySummarizer: countingSummarizer(),
    });
    const afterFirst = await loadMemory(tenantOn, first.endUserId!);
    expect(afterFirst).toContain("hiking boots");

    // Same end_user, new conversation.
    const secondConvId = await withTenant(tenantOn, async (tx) => {
      const [c] = await tx
        .insert(conversations)
        .values({ tenantId: tenantOn, channel: "widget", status: "closed", endUserId: first.endUserId! })
        .returning({ id: conversations.id });
      await tx.insert(messages).values([
        { tenantId: tenantOn, conversationId: c!.id, role: "user", content: "What are your opening hours?" },
        { tenantId: tenantOn, conversationId: c!.id, role: "assistant", content: "I'm not sure, let me connect you with the team." },
      ]);
      return c!.id;
    });
    await analyzeConversation(tenantOn, secondConvId, {
      analyzer: heuristicAnalyzer,
      memorySummarizer: countingSummarizer(),
    });
    const afterSecond = await loadMemory(tenantOn, first.endUserId!);
    expect(afterSecond).toContain("opening hours");
    expect(afterSecond).toContain("Earlier:"); // prior memory folded in
  });

  it("does NOT write memory when the tenant toggle is off", async () => {
    const tenantOff = await makeTenant({ memory_enabled: false });
    const { conversationId, endUserId } = await seedConversation(tenantOff, {
      withEndUser: true,
      question: "Do you deliver to Batumi?",
    });
    const summarizer = countingSummarizer();

    const outcome = await analyzeConversation(tenantOff, conversationId, {
      analyzer: heuristicAnalyzer,
      memorySummarizer: summarizer,
    });

    expect(outcome.status).toBe("analyzed");
    expect(summarizer.calls()).toBe(0); // toggle off → summarizer never called
    expect(await loadMemory(tenantOff, endUserId!)).toBeNull();
  });

  it("does NOT write memory when no summarizer is injected (default path unchanged)", async () => {
    const { conversationId, endUserId } = await seedConversation(tenantOn, {
      withEndUser: true,
      question: "Any discounts?",
    });
    const outcome = await analyzeConversation(tenantOn, conversationId, {
      analyzer: heuristicAnalyzer,
    });
    expect(outcome.status).toBe("analyzed");
    expect(await loadMemory(tenantOn, endUserId!)).toBeNull();
  });

  it("does NOT crash and writes nothing when the conversation has no end_user", async () => {
    const { conversationId, endUserId } = await seedConversation(tenantOn, {
      withEndUser: false,
      question: "Where are you located?",
    });
    expect(endUserId).toBeNull();
    const summarizer = countingSummarizer();
    const outcome = await analyzeConversation(tenantOn, conversationId, {
      analyzer: heuristicAnalyzer,
      memorySummarizer: summarizer,
    });
    expect(outcome.status).toBe("analyzed");
    expect(summarizer.calls()).toBe(0);
  });
});
