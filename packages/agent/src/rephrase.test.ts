/**
 * rephraseTeamAnswer — the §11.1/§11.4 escalation relay, driven end-to-end by the
 * deterministic mock model (no provider key). We prove the wiring: ONE model call
 * on the tenant key that returns the model's text, and a graceful fall-back to the
 * raw team answer when the model returns nothing usable. The mock's per-call
 * providerOptions seam (a plan + forced `text`) makes the output deterministic —
 * the honest path's canned replies are not meaningful for a rephrase.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AgentTenantView } from "./run";
import { rephraseTeamAnswer } from "./rephrase";

function tenant(overrides: Partial<AgentTenantView> = {}): AgentTenantView {
  return {
    id: randomUUID(),
    name: "Batumi Boutique",
    litellmKey: null,
    settings: { tone: "warm and playful" },
    ...overrides,
  };
}

describe("rephraseTeamAnswer", () => {
  it("returns the model's on-brand reply (deterministic via the mock seam)", async () => {
    const text = await rephraseTeamAnswer({
      tenant: tenant(),
      question: "Do we ship to Batumi?",
      answer: "Yes, 2-3 business days.",
      providerOptions: {
        chatyMock: { plan: "answer_without_tool", text: "Yes! We ship to Batumi in 2-3 business days." },
      },
    });
    expect(text).toBe("Yes! We ship to Batumi in 2-3 business days.");
  });

  it("falls back to the raw team answer when the model returns nothing usable", async () => {
    const text = await rephraseTeamAnswer({
      tenant: tenant(),
      question: "How long is the warranty?",
      answer: "The warranty is 12 months.",
      // Force an empty/whitespace model output → the customer still gets the fact.
      providerOptions: { chatyMock: { plan: "answer_without_tool", text: "   " } },
    });
    expect(text).toBe("The warranty is 12 months.");
  });

  it("runs against a tenant with no tone/settings (default voice, no throw)", async () => {
    const text = await rephraseTeamAnswer({
      tenant: tenant({ settings: null }),
      question: "Q",
      answer: "We accept Visa and Mastercard.",
      providerOptions: { chatyMock: { plan: "answer_without_tool", text: "We take Visa and Mastercard!" } },
    });
    expect(text).toBe("We take Visa and Mastercard!");
  });
});
