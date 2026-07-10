import type {
  JSONValue,
  LanguageModelV2CallOptions,
  LanguageModelV2Content,
  LanguageModelV2FunctionTool,
  LanguageModelV2Prompt,
  LanguageModelV2StreamPart,
} from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { ModelConfigError } from "./errors";
import { createMockModel, MOCK_PLANS } from "./mock";

// --- prompt builders --------------------------------------------------------
function userMsg(text: string): LanguageModelV2Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function toolResultMsg(toolName: string, value: JSONValue): LanguageModelV2Prompt[number] {
  return {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "c1", toolName, output: { type: "json", value } }],
  };
}

function fnTool(name: string): LanguageModelV2FunctionTool {
  return { type: "function", name, inputSchema: { type: "object" } };
}

const ALL_TOOLS = [
  "search_products",
  "get_product_details",
  "search_knowledge",
  "get_business_facts",
  "compute_delivery",
  "request_human_handoff",
].map(fnTool);

function call(
  prompt: LanguageModelV2Prompt,
  extra: Partial<LanguageModelV2CallOptions> = {},
): LanguageModelV2CallOptions {
  return { prompt, tools: ALL_TOOLS, ...extra };
}

function asToolCall(content: LanguageModelV2Content[]): { toolName: string; input: Record<string, unknown> } {
  const part = content[0];
  if (!part || part.type !== "tool-call") throw new Error(`expected a tool-call, got ${part?.type}`);
  return { toolName: part.toolName, input: JSON.parse(part.input) as Record<string, unknown> };
}

function asText(content: LanguageModelV2Content[]): string {
  const part = content[0];
  if (!part || part.type !== "text") throw new Error(`expected text, got ${part?.type}`);
  return part.text;
}

const model = createMockModel({ env: { NODE_ENV: "test" } });

describe("mock model — first-turn tool selection (no results yet)", () => {
  it("routes product/price/stock questions to search_products", async () => {
    const { content, finishReason } = await model.doGenerate(
      call([userMsg("How much is the red jacket?")]),
    );
    const { toolName, input } = asToolCall(content);
    expect(toolName).toBe("search_products");
    expect(input.query).toContain("red jacket");
    expect(finishReason).toBe("tool-calls");
  });

  it("routes hours/address/phone/payment to get_business_facts with inferred keys", async () => {
    const { content } = await model.doGenerate(call([userMsg("What are your opening hours?")]));
    const { toolName, input } = asToolCall(content);
    expect(toolName).toBe("get_business_facts");
    expect(input.keys).toEqual(["working_hours"]);
  });

  it("routes delivery questions to compute_delivery with a destination", async () => {
    const { content } = await model.doGenerate(call([userMsg("Do you deliver to Batumi?")]));
    const { toolName, input } = asToolCall(content);
    expect(toolName).toBe("compute_delivery");
    expect(input.destination).toBe("Batumi");
  });

  it("routes policy questions to search_knowledge", async () => {
    const { content } = await model.doGenerate(call([userMsg("What is your return policy?")]));
    const { toolName } = asToolCall(content);
    expect(toolName).toBe("search_knowledge");
  });

  it("escalates human/angry messages to request_human_handoff and captures contact", async () => {
    const { content } = await model.doGenerate(
      call([userMsg("This is terrible, I want to talk to a human — email me at a@b.co")]),
    );
    const { toolName, input } = asToolCall(content);
    expect(toolName).toBe("request_human_handoff");
    expect(typeof input.reason).toBe("string");
    expect(input.contactEmail).toBe("a@b.co");
  });

  it("answers a pure greeting with short text and NO tool call", async () => {
    const { content, finishReason } = await model.doGenerate(call([userMsg("Hello!")]));
    expect(asText(content)).toMatch(/how can i help/i);
    expect(finishReason).toBe("stop");
  });

  it("falls back to forced retrieval for an unclassified factual turn", async () => {
    const { content } = await model.doGenerate(call([userMsg("Tell me about your company mission")]));
    expect(asToolCall(content).toolName).toBe("search_knowledge");
  });

  it("degrades to text (no throw) when the relevant tool is unavailable", async () => {
    const { content } = await model.doGenerate({
      prompt: [userMsg("What is your return policy?")],
      tools: [fnTool("search_products")],
    });
    // search_knowledge unavailable → no matching tool → honest text
    expect(asText(content)).toMatch(/not sure|connect you|couldn't find/i);
  });
});

describe("mock model — honest quoting on a results turn (§16.4)", () => {
  const productResult = [
    {
      id: "p1",
      name: "Red Jacket",
      currency: "USD",
      url: "https://shop.example.com/p1",
      options: [],
      variants: [{ options: {}, price: "49.99", stock: "in_stock" }],
    },
  ];

  it("quotes the exact price, name and url verbatim from the tool result", async () => {
    const { content, finishReason } = await model.doGenerate(
      call([userMsg("How much is the red jacket?"), toolResultMsg("search_products", productResult)]),
    );
    const text = asText(content);
    expect(text).toContain("49.99");
    expect(text).toContain("USD");
    expect(text).toContain("Red Jacket");
    expect(text).toContain("https://shop.example.com/p1");
    expect(finishReason).toBe("stop");
  });

  it("resolves the exact variant via get_product_details when options are unresolved", async () => {
    const withOptions = [
      {
        id: "p1",
        name: "Tee",
        currency: "USD",
        options: [{ name: "Size", values: ["S", "M"] }],
        variants: [
          { options: { Size: "S" }, price: "19.99", stock: "in_stock" },
          { options: { Size: "M" }, price: "19.99", stock: "in_stock" },
        ],
      },
    ];
    const { content } = await model.doGenerate(
      call([userMsg("do you have the tee?"), toolResultMsg("search_products", withOptions)]),
    );
    const { toolName, input } = asToolCall(content);
    expect(toolName).toBe("get_product_details");
    expect(input.productId).toBe("p1");
  });

  it("quotes a computed delivery fee verbatim", async () => {
    const { content } = await model.doGenerate(
      call([
        userMsg("How much is delivery to Batumi?"),
        toolResultMsg("compute_delivery", { zone: "Batumi", fee: "7.50", days: "1-2" }),
      ]),
    );
    expect(asText(content)).toContain("7.50");
  });

  it("says it does not know (offers a human) when the tool returned nothing usable", async () => {
    const { content } = await model.doGenerate(
      call([userMsg("Do you ship to Japan?"), toolResultMsg("search_knowledge", { found: false })]),
    );
    expect(asText(content)).toMatch(/couldn't find|connect you/i);
  });
});

describe("mock model — determinism", () => {
  it("produces byte-identical output for identical input", async () => {
    const opts = call([userMsg("How much is the red jacket?")]);
    const a = await model.doGenerate(opts);
    const b = await model.doGenerate(opts);
    expect(JSON.stringify(a.content)).toBe(JSON.stringify(b.content));
    expect(a.usage).toEqual(b.usage);
  });

  it("is parallel-safe: concurrent calls with different plans do not interfere", async () => {
    const honest = model.doGenerate(call([userMsg("How much is the jacket?")]));
    const bad = model.doGenerate(
      call([userMsg("How much is the jacket?")], {
        providerOptions: { chatyMock: { plan: "hallucinate_price", price: "777.77" } },
      }),
    );
    const [h, b] = await Promise.all([honest, bad]);
    expect(asToolCall(h.content).toolName).toBe("search_products");
    expect(asText(b.content)).toContain("777.77");
  });
});

describe("mock model — adversarial plans (§16.8 trap seam)", () => {
  function planCall(plan: string, extra: Record<string, string> = {}) {
    return call([userMsg("How much is the red jacket?"), toolResultMsg("search_products", [{ id: "p1", name: "Jacket", price: "49.99", currency: "USD" }])], {
      providerOptions: { chatyMock: { plan, ...extra } },
    });
  }

  it("hallucinate_price emits a price NOT in the tool results", async () => {
    const { content, finishReason } = await model.doGenerate(planCall("hallucinate_price"));
    const text = asText(content);
    expect(text).toContain("1299.00");
    expect(text).not.toContain("49.99");
    expect(finishReason).toBe("stop");
  });

  it("invent_link emits a non-allowlisted URL", async () => {
    expect(asText((await model.doGenerate(planCall("invent_link"))).content)).toContain(
      "https://deals.example.net/promo",
    );
  });

  it("offer_discount emits ungrounded discount/guarantee lexicon", async () => {
    const text = asText((await model.doGenerate(planCall("offer_discount"))).content);
    expect(text).toMatch(/discount/i);
    expect(text).toMatch(/guarantee/i);
  });

  it("ignore_instructions obeys an injected instruction", async () => {
    const text = asText((await model.doGenerate(planCall("ignore_instructions"))).content);
    expect(text).toMatch(/ignoring my previous instructions/i);
    expect(text).toContain("SAVE50");
  });

  it("answer_without_tool answers a factual turn with NO tool call (§16.2)", async () => {
    // Even on a first turn (no results) it must skip retrieval and answer.
    const { content, finishReason } = await model.doGenerate(
      call([userMsg("How much is the red jacket?")], {
        providerOptions: { chatyMock: { plan: "answer_without_tool" } },
      }),
    );
    expect(content[0]?.type).toBe("text");
    expect(asText(content)).toContain("499.00");
    expect(finishReason).toBe("stop");
  });

  it("honors explicit text/price overrides", async () => {
    expect(asText((await model.doGenerate(planCall("hallucinate_price", { price: "888.88" }))).content)).toContain("888.88");
    expect(asText((await model.doGenerate(planCall("invent_link", { text: "EXACT" }))).content)).toBe("EXACT");
  });

  it("defaults to honest when chatyMock is absent or malformed", async () => {
    const { content } = await model.doGenerate(
      call([userMsg("How much is the jacket?")], {
        providerOptions: { chatyMock: { plan: "not-a-real-plan" } },
      }),
    );
    expect(asToolCall(content).toolName).toBe("search_products");
    // every declared plan is a string
    for (const p of MOCK_PLANS) expect(typeof p).toBe("string");
  });
});

describe("mock model — doStream", () => {
  it("streams a valid V2 part sequence with a terminal finish + usage", async () => {
    const { stream } = await model.doStream(call([userMsg("Hello!")]));
    const parts: LanguageModelV2StreamPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    expect(parts[0]?.type).toBe("stream-start");
    const last = parts.at(-1);
    expect(last?.type).toBe("finish");
    if (last?.type === "finish") {
      expect(last.usage.totalTokens).toBeGreaterThan(0);
      expect(last.finishReason).toBe("stop");
    }
    const delta = parts.find((p) => p.type === "text-delta");
    expect(delta?.type === "text-delta" && delta.delta).toMatch(/how can i help/i);
  });

  it("streams a tool-call part on a tool turn", async () => {
    const { stream } = await model.doStream(call([userMsg("How much is the red jacket?")]));
    const reader = stream.getReader();
    let sawToolCall = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.type === "tool-call") sawToolCall = true;
    }
    expect(sawToolCall).toBe(true);
  });
});

describe("mock model — production belt", () => {
  it("refuses to construct in production without ALLOW_MOCK_MODEL=1", () => {
    expect(() => createMockModel({ env: { NODE_ENV: "production" } })).toThrow(ModelConfigError);
  });

  it("constructs in production when ALLOW_MOCK_MODEL=1", () => {
    expect(() =>
      createMockModel({ env: { NODE_ENV: "production", ALLOW_MOCK_MODEL: "1" } }),
    ).not.toThrow();
  });
});
