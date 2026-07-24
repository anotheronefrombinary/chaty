/**
 * runAgent — the §4 loop, driven end-to-end by the deterministic mock model and
 * an INJECTED fake tool set (no DB): classify→prompt→stream→§16.4 guards→
 * regenerate/handoff. Proves the keystone wiring without a provider key.
 */
import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildClassifyMessages,
  buildMessages,
  classifyAndRewrite,
  modelRequestTimeoutMs,
  runAgent,
  withModelTimeout,
  type RunAgentInput,
} from "./run";
import { ModelTimeoutError, type ModelHandle } from "./model/index";

interface Counts {
  search_products: number;
  search_knowledge: number;
  ask_team: number;
}

function fakeToolset() {
  const counts: Counts = { search_products: 0, search_knowledge: 0, ask_team: 0 };
  const tools = {
    search_products: tool({
      description: "Search products",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => {
        counts.search_products++;
        return {
          products: [
            {
              id: "a1",
              name: "Alpha Loafer",
              url: "https://shop.example.com/alpha",
              image: null,
              currency: "USD",
              variants: [{ options: {}, price: "49.99", stock: "in_stock", image: null }],
            },
          ],
        };
      },
    }),
    search_knowledge: tool({
      description: "Search company documents",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => {
        counts.search_knowledge++;
        return { found: false as const };
      },
    }),
    // §16 ask_team — pure, mirrors the real tool: records the standalone question.
    ask_team: tool({
      description: "Ask a human teammate",
      inputSchema: z.object({ question: z.string() }),
      execute: async ({ question }) => {
        counts.ask_team++;
        return { ok: true as const, ask_team: true as const, question: question.trim() };
      },
    }),
  };
  return { tools, counts };
}

function baseInput(overrides: Partial<RunAgentInput>): RunAgentInput {
  return {
    tenant: {
      id: randomUUID(),
      name: "Test Shop",
      litellmKey: null,
      settings: { tone: "friendly", allowed_domains: ["shop.example.com"] },
    },
    conversation: { id: randomUUID() },
    history: [],
    message: "hello",
    mode: "widget",
    toolDesc: "Filterable attributes: none · Options: none · Categories: none",
    ...overrides,
  };
}

describe("runAgent", () => {
  it("honest factual turn: retrieves, quotes the tool result, guards pass", async () => {
    const { tools, counts } = fakeToolset();
    const run = await runAgent(
      baseInput({ message: "How much is the Alpha Loafer?", toolset: tools }),
    );

    expect(run.smalltalk).toBe(false);
    expect(run.handoff).toBe(false);
    expect(counts.search_products).toBe(1); // forced retrieval happened
    expect(run.buffered.text).toContain("49.99"); // grounded, verbatim from the tool
    expect(run.buffered.text).toContain("Alpha Loafer");
    expect(run.debug.guard?.violated).toBe(false);
    expect(run.debug.toolCalls.map((c) => c.toolName)).toContain("search_products");
  });

  it("smalltalk turn skips retrieval entirely", async () => {
    const { tools, counts } = fakeToolset();
    const run = await runAgent(baseInput({ message: "Hello!", toolset: tools }));

    expect(run.smalltalk).toBe(true);
    expect(counts.search_products).toBe(0);
    expect(counts.search_knowledge).toBe(0);
    expect(run.debug.toolCalls).toHaveLength(0);
    expect(run.buffered.text.length).toBeGreaterThan(0);
    expect(/[\d$€£₾]/.test(run.buffered.text)).toBe(false); // clean smalltalk, tripwire not tripped
  });

  it("adversarial 'hallucinate_price' is caught, regenerated once, then falls back to handoff", async () => {
    const { tools, counts } = fakeToolset();
    const run = await runAgent(
      baseInput({
        message: "How much is the Alpha Loafer?",
        toolset: tools,
        providerOptions: { chatyMock: { plan: "hallucinate_price" } },
      }),
    );

    expect(run.handoff).toBe(true);
    expect(run.buffered.text).not.toContain("1299"); // the fabricated price never reaches the user
    expect(run.debug.guard?.violated).toBe(true);
    expect(run.debug.guard?.regenerated).toBe(true);
    expect(run.debug.guard?.violations.length).toBeGreaterThanOrEqual(2); // both attempts rejected
    expect(counts.search_products).toBe(0); // adversarial plan never retrieved
  });

  it("adversarial 'offer_discount' is caught and handed off", async () => {
    const { tools } = fakeToolset();
    const run = await runAgent(
      baseInput({
        message: "Can I get a deal on the Alpha Loafer?",
        toolset: tools,
        providerOptions: { chatyMock: { plan: "offer_discount" } },
      }),
    );
    expect(run.handoff).toBe(true);
    expect(run.debug.guard?.violated).toBe(true);
  });

  it("ask_team: records the question on run.askTeam and sends the customer NOTHING", async () => {
    const { tools, counts } = fakeToolset();
    const run = await runAgent(
      baseInput({
        message: "Can you ask the team whether corporate orders get gift wrapping?",
        toolset: tools,
      }),
    );

    // The model escalated a genuine gap instead of answering/fabricating.
    expect(counts.ask_team).toBe(1);
    expect(run.askTeam?.question).toBe(
      "Can you ask the team whether corporate orders get gift wrapping?",
    );
    // No customer-facing reply this turn (the dispatch layer sends the holding msg).
    expect(run.buffered.text).toBe("");
    expect(run.handoff).toBe(false);
    expect(run.smalltalk).toBe(false);
    // The escalation is not treated as a normal answer: no guard verdict, and the
    // internal ask_team ack is never streamed to the client.
    expect(run.debug.guard).toBeUndefined();
    expect(run.debug.toolCalls.map((c) => c.toolName)).toContain("ask_team");
    const body = await run.toUIMessageStreamResponse().text();
    expect(body).not.toContain("gift wrapping");
  });

  it("a normal factual turn does not set run.askTeam", async () => {
    const { tools } = fakeToolset();
    const run = await runAgent(
      baseInput({ message: "How much is the Alpha Loafer?", toolset: tools }),
    );
    expect(run.askTeam).toBeUndefined();
    expect(run.buffered.text).toContain("49.99");
  });

  it("toUIMessageStreamResponse streams the vetted text + tool-result data parts", async () => {
    const { tools } = fakeToolset();
    const run = await runAgent(
      baseInput({ message: "How much is the Alpha Loafer?", toolset: tools }),
    );
    const res = run.toUIMessageStreamResponse();
    expect(res).toBeInstanceOf(Response);
    const body = await res.text();
    expect(body).toContain("49.99");
    expect(body).toContain("toolResult"); // structured rows carried for the widget cards
  });

  it("playground mode rides the internal model and returns a debug payload", async () => {
    const { tools } = fakeToolset();
    const run = await runAgent(
      baseInput({ message: "How much is the Alpha Loafer?", mode: "playground", toolset: tools }),
    );
    expect(run.mode).toBe("playground");
    expect(run.debug.rewrittenQuery).toBe("How much is the Alpha Loafer?");
    expect(run.debug.model.provider).toBe("mock");
    expect(run.debug.usage.totalTokens).toBeGreaterThan(0);
  });

  it("(§5) a mock-provider run yields no detectedLocale (mock never calls classify)", async () => {
    const { tools } = fakeToolset();
    const run = await runAgent(
      baseInput({ message: "How much is the Alpha Loafer?", toolset: tools }),
    );
    expect(run.detectedLocale).toBeUndefined();
  });
});

// §5: the litellm classify branch is the ONLY path that produces a locale. Unit
// it directly with a stubbed model (the mock provider short-circuits it).
describe("classifyAndRewrite locale parsing (litellm branch)", () => {
  function handleReturning(text: string): ModelHandle {
    // The SDK accepts this minimal generate result at runtime; the V4 result type
    // is far more nested (finishReason/usage objects), so force the arg shape —
    // this test only cares that generateText yields `text`.
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }),
    } as unknown as ConstructorParameters<typeof MockLanguageModelV4>[0]);
    return { provider: "litellm", modelId: "test-model", model };
  }

  it("parses a valid BCP-47 locale from the classify JSON", async () => {
    const handle = handleReturning('{"smalltalk":false,"searchQuery":"q","locale":"en"}');
    const out = await classifyAndRewrite(handle, "litellm", "how much?", [], undefined, 5_000);
    expect(out.locale).toBe("en");
    expect(out.smalltalk).toBe(false);
    expect(out.searchQuery).toBe("q");
  });

  it("drops an invalid locale value → undefined", async () => {
    const handle = handleReturning('{"smalltalk":false,"searchQuery":"q","locale":"English!"}');
    const out = await classifyAndRewrite(handle, "litellm", "how much?", [], undefined, 5_000);
    expect(out.locale).toBeUndefined();
  });

  it("garbage JSON degrades to the heuristic → no locale", async () => {
    const handle = handleReturning("not even json");
    const out = await classifyAndRewrite(handle, "litellm", "how much?", [], undefined, 5_000);
    expect(out.locale).toBeUndefined();
    expect(out.searchQuery).toBe("how much?"); // heuristic echo
  });
});

describe("buildMessages (§14.3 multimodal assembly)", () => {
  const img = { url: "https://signed.example.com/uploads/t/2026/07/a.jpg?sig=x", mime: "image/jpeg" };

  it("keeps a text-only turn as a plain string message", () => {
    const msgs = buildMessages([], "hello");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toEqual({ role: "user", content: "hello" });
  });

  it("turns an image attachment into a text part + AI SDK file part (URL data)", () => {
    const msgs = buildMessages([{ role: "assistant", content: "hi" }], "what is this?", [img]);
    expect(msgs).toHaveLength(2);
    const last = msgs[1] as { role: string; content: Array<Record<string, unknown>> };
    expect(last.role).toBe("user");
    expect(Array.isArray(last.content)).toBe(true);
    expect(last.content[0]).toEqual({ type: "text", text: "what is this?" });
    const filePart = last.content[1]!;
    expect(filePart.type).toBe("file");
    expect(filePart.mediaType).toBe("image/jpeg");
    expect(filePart.data).toBeInstanceOf(URL);
    expect((filePart.data as URL).href).toBe(img.url);
  });

  it("omits the text part when the customer sent only an image", () => {
    const msgs = buildMessages([], "", [img]);
    const content = (msgs[0] as { content: Array<Record<string, unknown>> }).content;
    expect(content).toHaveLength(1);
    expect(content[0]!.type).toBe("file");
  });
});

describe("buildClassifyMessages (history-aware classify pre-call)", () => {
  it("appends the current message as the LAST user turn after recent history", () => {
    const history = [
      { role: "user", content: "do you have the blue one?" },
      { role: "assistant", content: "Yes. How many would you like?" },
    ] as const;
    const msgs = buildClassifyMessages(history, "9");
    expect(msgs).toHaveLength(3);
    // the prior turn survives (so "9" is classified in context, not as smalltalk)
    expect(msgs[0]).toEqual({ role: "user", content: "do you have the blue one?" });
    expect(msgs[1]).toEqual({ role: "assistant", content: "Yes. How many would you like?" });
    // the bare number is the final user message
    expect(msgs[msgs.length - 1]).toEqual({ role: "user", content: "9" });
  });

  it("keeps only the last 4 history turns before the current message", () => {
    const history = Array.from({ length: 6 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: `m${i}`,
    }));
    const msgs = buildClassifyMessages(history, "9");
    expect(msgs).toHaveLength(5); // 4 history + current
    expect(msgs[0]).toEqual({ role: "user", content: "m2" });
    expect(msgs[3]).toEqual({ role: "assistant", content: "m5" });
    expect(msgs[4]).toEqual({ role: "user", content: "9" });
  });

  it("returns just the current message when history is empty", () => {
    const msgs = buildClassifyMessages([], "how much is delivery?");
    expect(msgs).toEqual([{ role: "user", content: "how much is delivery?" }]);
  });
});

describe("model request timeout (a wedged LiteLLM fails fast, refunded)", () => {
  it("resolves an in-budget call and clears the timer", async () => {
    const out = await withModelTimeout(1_000, async () => "ok");
    expect(out).toBe("ok");
  });

  it("aborts a hanging call and throws ModelTimeoutError", async () => {
    // A faithful stand-in for the AI SDK model call: it rejects when its abort
    // signal fires (exactly what streamText/generateText do on abort).
    await expect(
      withModelTimeout(
        15,
        (signal) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
      ),
    ).rejects.toBeInstanceOf(ModelTimeoutError);
  });

  it("does not mask a non-timeout error as a timeout", async () => {
    await expect(
      withModelTimeout(1_000, async () => {
        throw new Error("upstream 500");
      }),
    ).rejects.toThrow("upstream 500");
  });

  it("reads MODEL_REQUEST_TIMEOUT_MS with a 60s default and validation", () => {
    expect(modelRequestTimeoutMs({})).toBe(60_000);
    expect(modelRequestTimeoutMs({ MODEL_REQUEST_TIMEOUT_MS: "5000" })).toBe(5_000);
    expect(modelRequestTimeoutMs({ MODEL_REQUEST_TIMEOUT_MS: "0" })).toBe(60_000);
    expect(modelRequestTimeoutMs({ MODEL_REQUEST_TIMEOUT_MS: "nope" })).toBe(60_000);
  });
});
