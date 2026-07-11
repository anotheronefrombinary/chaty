/**
 * §14.3 returning-customer memory in the run loop: when the handler passes a
 * recognized visitor's `knownCustomerContext` AND the tenant's memory toggle is
 * on, runAgent appends a "Known customer context: …" block to the system prompt
 * (surfaced as debug.memory.applied). New visitors and memory-disabled tenants
 * get nothing. Driven by the deterministic mock model + an injected fake toolset
 * (no DB, no provider key).
 */
import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent, type RunAgentInput } from "./run";

function fakeToolset() {
  return {
    search_knowledge: tool({
      description: "Search company documents",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => ({ found: false as const }),
    }),
  };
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
    message: "What are your opening hours?",
    mode: "widget",
    toolDesc: "Filterable attributes: none · Options: none · Categories: none",
    toolset: fakeToolset(),
    ...overrides,
  };
}

const MEMORY = "Nino. Interested in hiking boots, size 44. Placed one order last month.";

describe("runAgent — returning-customer memory (§14.3)", () => {
  it("applies the memory block for a returning end_user (factual turn)", async () => {
    const run = await runAgent(baseInput({ knownCustomerContext: MEMORY }));
    expect(run.debug.memory?.applied).toBe(true);
  });

  it("applies the memory block on a smalltalk turn too (recognized greeting)", async () => {
    const run = await runAgent(baseInput({ message: "Hello!", knownCustomerContext: MEMORY }));
    expect(run.smalltalk).toBe(true);
    expect(run.debug.memory?.applied).toBe(true);
  });

  it("does NOT apply memory for a new visitor (no context)", async () => {
    const run = await runAgent(baseInput({}));
    expect(run.debug.memory?.applied).toBe(false);
  });

  it("does NOT apply memory when the tenant toggle is off", async () => {
    const run = await runAgent(
      baseInput({
        knownCustomerContext: MEMORY,
        tenant: {
          id: randomUUID(),
          name: "Test Shop",
          litellmKey: null,
          settings: { tone: "friendly", memory_enabled: false },
        },
      }),
    );
    expect(run.debug.memory?.applied).toBe(false);
  });

  it("treats empty/whitespace context as no memory", async () => {
    const run = await runAgent(baseInput({ knownCustomerContext: "   " }));
    expect(run.debug.memory?.applied).toBe(false);
  });
});
