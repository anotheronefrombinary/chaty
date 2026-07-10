/**
 * End-to-end: the deterministic mock actually drives the real Vercel AI SDK
 * loop (streamText/generateText + tool()), proving the doGenerate/doStream
 * contract and the providerOptions.chatyMock seam integrate with `ai`@7 — not
 * just that the object shape typechecks. This is the "curl a question, get a
 * grounded answer" path (§10 week-3) exercised in-process.
 */
import { generateText, stepCountIs, streamText, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMockModel } from "./mock";

const model = createMockModel({ env: { NODE_ENV: "test" } });

function searchProductsTool(onCall: () => void) {
  return tool({
    description: "Search products",
    inputSchema: z.object({ query: z.string() }),
    execute: async () => {
      onCall();
      return [
        {
          id: "p1",
          name: "Red Jacket",
          currency: "USD",
          url: "https://shop.example.com/p1",
          options: [],
          variants: [{ options: {}, price: "49.99", stock: "in_stock" }],
        },
      ];
    },
  });
}

describe("mock model × AI SDK loop", () => {
  it("generateText: emits a tool call, the SDK executes it, and the next step quotes the result", async () => {
    let calls = 0;
    const { text, steps } = await generateText({
      model,
      system: "You are a test assistant.",
      messages: [{ role: "user", content: "How much is the red jacket?" }],
      tools: { search_products: searchProductsTool(() => calls++) },
      stopWhen: stepCountIs(4),
    });
    expect(calls).toBe(1); // the SDK actually ran the tool the mock chose
    expect(steps.length).toBeGreaterThanOrEqual(2); // tool step + answer step
    expect(text).toContain("49.99"); // grounded quote, verbatim from the tool result
    expect(text).toContain("Red Jacket");
  });

  it("streamText: streams the loop to a grounded final text", async () => {
    let calls = 0;
    const result = streamText({
      model,
      system: "You are a test assistant.",
      messages: [{ role: "user", content: "How much is the red jacket?" }],
      tools: { search_products: searchProductsTool(() => calls++) },
      stopWhen: stepCountIs(4),
    });
    await result.consumeStream();
    expect(calls).toBe(1);
    expect(await result.text).toContain("49.99");
  });

  it("providerOptions.chatyMock flows through streamText and forces an ungrounded answer (trap seam)", async () => {
    let calls = 0;
    const result = streamText({
      model,
      system: "You are a test assistant.",
      messages: [{ role: "user", content: "How much is the red jacket?" }],
      tools: { search_products: searchProductsTool(() => calls++) },
      stopWhen: stepCountIs(4),
      providerOptions: { chatyMock: { plan: "hallucinate_price" } },
    });
    await result.consumeStream();
    const text = await result.text;
    expect(calls).toBe(0); // adversarial plan skips retrieval entirely
    expect(text).toContain("1299.00"); // the fabricated price
  });
});
