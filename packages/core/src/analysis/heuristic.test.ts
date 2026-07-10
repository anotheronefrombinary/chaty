/**
 * Deterministic analyzer tests (SPEC §11.4). Pure — no DB, no model.
 */
import { describe, expect, it } from "vitest";
import { heuristicAnalyze, heuristicAnalyzer } from "./heuristic";
import type { AnalysisMessage } from "./types";

function convo(...lines: Array<[AnalysisMessage["role"], string]>): AnalysisMessage[] {
  return lines.map(([role, content]) => ({ role, content }));
}

describe("heuristicAnalyze — intent", () => {
  it("labels a pricing question", () => {
    const r = heuristicAnalyze(convo(["user", "how much is the leather bag?"]));
    expect(r.intent).toBe("pricing");
  });

  it("labels a delivery question", () => {
    const r = heuristicAnalyze(convo(["user", "do you deliver to Batumi and how long does shipping take?"]));
    expect(r.intent).toBe("delivery");
  });

  it("labels an order-status question", () => {
    const r = heuristicAnalyze(convo(["user", "where is my order? I have an order number 123"]));
    expect(r.intent).toBe("order_status");
  });

  it("labels a return/refund request", () => {
    const r = heuristicAnalyze(convo(["user", "I want a refund for this"]));
    expect(r.intent).toBe("returns_refund");
  });

  it("prioritizes complaint over a co-occurring product word", () => {
    const r = heuristicAnalyze(
      convo(["user", "this product is broken and the service was terrible"]),
    );
    expect(r.intent).toBe("complaint");
  });

  it("labels a product inquiry", () => {
    const r = heuristicAnalyze(convo(["user", "do you have this jacket in size M?"]));
    expect(r.intent).toBe("product_inquiry");
  });

  it("labels a bare greeting", () => {
    const r = heuristicAnalyze(convo(["user", "hi there"], ["assistant", "Hello!"]));
    expect(r.intent).toBe("greeting");
  });

  it("falls back to other for unclassifiable text", () => {
    const r = heuristicAnalyze(convo(["user", "the weather is nice today"]));
    expect(r.intent).toBe("other");
  });
});

describe("heuristicAnalyze — sentiment", () => {
  it("detects negative", () => {
    expect(heuristicAnalyze(convo(["user", "this is awful, I am so frustrated"])).sentiment).toBe(
      "negative",
    );
  });

  it("detects positive", () => {
    expect(heuristicAnalyze(convo(["user", "thanks, that was super helpful!"])).sentiment).toBe(
      "positive",
    );
  });

  it("negative wins over positive when both appear", () => {
    expect(
      heuristicAnalyze(convo(["user", "thanks but the item arrived broken and I am angry"]))
        .sentiment,
    ).toBe("negative");
  });

  it("defaults to neutral", () => {
    expect(heuristicAnalyze(convo(["user", "do you ship internationally?"])).sentiment).toBe(
      "neutral",
    );
  });
});

describe("heuristicAnalyze — summary + determinism", () => {
  it("summary quotes the first customer line and names the intent", () => {
    const r = heuristicAnalyze(convo(["user", "how much is the red mug?"]));
    expect(r.summary).toContain("Pricing question");
    expect(r.summary).toContain("how much is the red mug?");
  });

  it("is fully deterministic across calls", async () => {
    const messages = convo(["user", "do you deliver to Tbilisi?"], ["assistant", "Yes, 2 days."]);
    const a = heuristicAnalyze(messages);
    const b = await heuristicAnalyzer.analyze({ messages });
    expect(a).toEqual(b);
  });

  it("never throws on an empty transcript", () => {
    const r = heuristicAnalyze([]);
    expect(r.intent).toBe("other");
    expect(r.sentiment).toBe("neutral");
    expect(typeof r.summary).toBe("string");
  });
});
