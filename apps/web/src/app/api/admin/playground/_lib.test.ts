/**
 * Playground orchestration — unit tests with an injected fake backend (no DB,
 * no model). Proves the §14.2 contract: credit-gate bypass, is_playground
 * flagging, the daily cap, and mode:'playground' routing to the agent core.
 */
import { describe, expect, it } from "vitest";
import type { AgentRun, RunAgentInput } from "@chaty/agent";
import {
  executePlaygroundChat,
  PlaygroundCapError,
  PlaygroundGlobalCapError,
  PLAYGROUND_DAILY_CAP,
  PLAYGROUND_GLOBAL_DAILY_CAP,
  type PlaygroundBackend,
  type PlaygroundTenant,
} from "./_lib";

const TENANT: PlaygroundTenant = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Test Shop",
  litellmKey: null,
  settings: { tone: "friendly" },
};

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  const usage = { inputTokens: 12, outputTokens: 8, totalTokens: 20 };
  return {
    mode: "playground",
    smalltalk: false,
    handoff: false,
    buffered: {
      text: "The Alpha Loafer is 49.99 USD.",
      toolResults: [
        { toolName: "search_products", output: { products: [{ id: "a1", name: "Alpha Loafer" }] } },
      ],
    },
    usage,
    debug: {
      rewrittenQuery: "price of Alpha Loafer",
      smalltalk: false,
      model: { provider: "mock", modelId: "mock-model" },
      toolCalls: [{ toolName: "search_products", input: { query: "Alpha Loafer" } }],
      toolResults: [
        { toolName: "search_products", output: { products: [{ id: "a1", name: "Alpha Loafer" }] } },
      ],
      retrievedChunks: [],
      usage,
      guard: { violated: false, regenerated: false, violations: [] },
    },
    toUIMessageStreamResponse: () => new Response(""),
    ...overrides,
  };
}

interface Recorder {
  countCalls: number;
  globalBumpCalls: number;
  startTurnArgs: Array<{ conversationId: string | undefined; text: string; isPlayground: boolean }>;
  finishTurnArgs: Array<{ conversationId: string; isPlayground: boolean }>;
  runInputs: RunAgentInput[];
}

function makeBackend(opts: {
  todaysReplies?: number;
  globalUsed?: number;
  conversationId?: string;
  run?: AgentRun;
}): { backend: PlaygroundBackend; rec: Recorder } {
  const rec: Recorder = {
    countCalls: 0,
    globalBumpCalls: 0,
    startTurnArgs: [],
    finishTurnArgs: [],
    runInputs: [],
  };
  const backend: PlaygroundBackend = {
    async countTodaysReplies() {
      rec.countCalls++;
      return opts.todaysReplies ?? 0;
    },
    async bumpGlobalDaily() {
      rec.globalBumpCalls++;
      return opts.globalUsed ?? 1;
    },
    async startTurn(turn) {
      rec.startTurnArgs.push(turn);
      return opts.conversationId ?? "conv-created";
    },
    async run(input) {
      rec.runInputs.push(input);
      return opts.run ?? makeRun();
    },
    async finishTurn(turn) {
      rec.finishTurnArgs.push({ conversationId: turn.conversationId, isPlayground: turn.isPlayground });
    },
  };
  return { backend, rec };
}

describe("executePlaygroundChat", () => {
  it("returns a real answer with no credit involvement (bypasses the zero-balance gate)", async () => {
    // TENANT stands in for a brand-new trial tenant at balance 0: there is no
    // credit collaborator in the backend at all, so nothing can gate on balance.
    const { backend, rec } = makeBackend({});
    const result = await executePlaygroundChat(TENANT, { message: "How much is the Alpha Loafer?" }, backend);

    expect(result.reply.text).toContain("49.99");
    expect(result.reply.handoff).toBe(false);
    expect(result.usage.totalTokens).toBe(20);
    // The whole PlaygroundBackend surface is DB/model only — no reserve/refund.
    expect(Object.keys(backend).sort()).toEqual(
      ["bumpGlobalDaily", "countTodaysReplies", "finishTurn", "run", "startTurn"].sort(),
    );
    expect(rec.runInputs).toHaveLength(1);
  });

  it("flags both persisted messages is_playground", async () => {
    const { backend, rec } = makeBackend({});
    await executePlaygroundChat(TENANT, { message: "hi" }, backend);

    expect(rec.startTurnArgs).toHaveLength(1);
    expect(rec.startTurnArgs[0]?.isPlayground).toBe(true);
    expect(rec.finishTurnArgs).toHaveLength(1);
    expect(rec.finishTurnArgs[0]?.isPlayground).toBe(true);
  });

  it("runs the agent core in mode:'playground' and surfaces the debug payload", async () => {
    const run = makeRun();
    const { backend, rec } = makeBackend({ run });
    const result = await executePlaygroundChat(TENANT, { message: "hours?" }, backend);

    expect(rec.runInputs[0]?.mode).toBe("playground");
    expect(rec.runInputs[0]?.tenant.id).toBe(TENANT.id);
    expect(result.debug).toBe(run.debug);
    expect(result.debug.rewrittenQuery).toBe("price of Alpha Loafer");
    expect(result.toolResults).toEqual(run.buffered.toolResults);
    expect(result.costUsd).toBeNull();
  });

  it("enforces the daily cap: at the cap it rejects before running or persisting", async () => {
    const { backend, rec } = makeBackend({ todaysReplies: PLAYGROUND_DAILY_CAP });
    await expect(
      executePlaygroundChat(TENANT, { message: "still testing" }, backend),
    ).rejects.toBeInstanceOf(PlaygroundCapError);

    expect(rec.runInputs).toHaveLength(0); // no inference spent past the cap
    expect(rec.startTurnArgs).toHaveLength(0); // and nothing persisted
    expect(rec.globalBumpCalls).toBe(0); // per-tenant cap trips first — no global slot consumed
  });

  it("enforces the platform-wide global cap: over it rejects after bumping, before running", async () => {
    // Under the per-tenant cap, but the shared global counter is already over.
    const { backend, rec } = makeBackend({
      todaysReplies: 0,
      globalUsed: PLAYGROUND_GLOBAL_DAILY_CAP + 1,
    });
    await expect(
      executePlaygroundChat(TENANT, { message: "abuse across many tenants" }, backend),
    ).rejects.toBeInstanceOf(PlaygroundGlobalCapError);

    expect(rec.globalBumpCalls).toBe(1); // the bump IS the gate
    expect(rec.runInputs).toHaveLength(0); // no inference past the global cap
    expect(rec.startTurnArgs).toHaveLength(0); // nothing persisted
  });

  it("allows the reply exactly AT the global cap (bump == cap is still within budget)", async () => {
    const { backend, rec } = makeBackend({ globalUsed: PLAYGROUND_GLOBAL_DAILY_CAP });
    const result = await executePlaygroundChat(TENANT, { message: "last global slot" }, backend);
    expect(result.reply.text).toContain("49.99");
    expect(rec.runInputs).toHaveLength(1);
  });

  it("allows the last reply under the cap and reports usage telemetry", async () => {
    const { backend } = makeBackend({ todaysReplies: PLAYGROUND_DAILY_CAP - 1 });
    const result = await executePlaygroundChat(TENANT, { message: "one more" }, backend);

    expect(result.dailyUsed).toBe(PLAYGROUND_DAILY_CAP);
    expect(result.dailyCap).toBe(PLAYGROUND_DAILY_CAP);
  });

  it("threads the conversation id back to the caller and into persistence", async () => {
    const { backend, rec } = makeBackend({ conversationId: "conv-abc" });
    const result = await executePlaygroundChat(
      TENANT,
      { message: "and in size M?", conversationId: "conv-abc" },
      backend,
    );

    expect(result.conversationId).toBe("conv-abc");
    expect(rec.startTurnArgs[0]?.conversationId).toBe("conv-abc");
    expect(rec.finishTurnArgs[0]?.conversationId).toBe("conv-abc");
  });

  it("passes the client-held transcript through as agent history", async () => {
    const { backend, rec } = makeBackend({});
    await executePlaygroundChat(
      TENANT,
      {
        message: "and in black?",
        history: [
          { role: "user", content: "show me loafers" },
          { role: "assistant", content: "Here is the Alpha Loafer." },
        ],
      },
      backend,
    );

    expect(rec.runInputs[0]?.history).toHaveLength(2);
    expect(rec.runInputs[0]?.history[0]?.content).toBe("show me loafers");
  });
});
