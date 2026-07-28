import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CUSTOMER_SPEED,
  DEMO_SCRIPT,
  MAX_TOTAL_MS,
  MS_PER_CHAR,
  READ_GAP_MS,
  TYPING_MAX_MS,
  TYPING_MIN_MS,
  stageDelays,
  totalMs,
  typingMs,
  type DemoTurn,
} from "./demo-script";

/**
 * The hero demo is the first thing a visitor sees, and it makes two claims that
 * only a test can keep honest:
 *
 *   1. every amount the scripted agent speaks traces to a row it cited, and
 *   2. the tools it calls are the tools the product actually has.
 *
 * (2) is checked against `packages/agent/src/tools/index.ts` on disk rather
 * than against a copied list — the same idiom as the isolation suite's route
 * inventory. Rename a tool in the agent and this fails, instead of the homepage
 * quietly advertising a tool that no longer exists.
 */

const TOOLS_SOURCE = fileURLToPath(
  new URL("../../../../../packages/agent/src/tools/index.ts", import.meta.url),
);

/**
 * Each tool's source block, keyed by the tool name as declared in `makeTools()`:
 * `    search_products: tool({` … up to the next such declaration.
 */
function realToolBlocks(): Map<string, string> {
  const source = readFileSync(TOOLS_SOURCE, "utf8");
  const starts = [...source.matchAll(/^\s{4}([a-z_]+): tool\(/gm)];
  const blocks = new Map<string, string>();
  for (const [i, match] of starts.entries()) {
    const end = starts[i + 1]?.index ?? source.length;
    blocks.set(match[1]!, source.slice(match.index!, end));
  }
  return blocks;
}

/** The `inputSchema: z.object({ … })` slice of one tool block. */
function inputSchemaOf(block: string): string {
  const start = block.indexOf("inputSchema:");
  const end = block.indexOf("execute:", start);
  return start === -1 ? "" : block.slice(start, end === -1 ? undefined : end);
}

describe("demo script — timing", () => {
  it("derives typing time by the documented formula", () => {
    const agent: DemoTurn = { role: "agent", text: "x".repeat(50) };
    expect(typingMs(agent)).toBe(50 * MS_PER_CHAR);

    const customer: DemoTurn = { role: "customer", text: "x".repeat(50) };
    expect(typingMs(customer)).toBe(Math.round(50 * MS_PER_CHAR * CUSTOMER_SPEED));
  });

  it("clamps to the 400–1800ms band before the customer multiplier", () => {
    expect(typingMs({ role: "agent", text: "hi" })).toBe(TYPING_MIN_MS);
    expect(typingMs({ role: "agent", text: "x".repeat(400) })).toBe(TYPING_MAX_MS);
    expect(typingMs({ role: "customer", text: "x".repeat(400) })).toBe(
      Math.round(TYPING_MAX_MS * CUSTOMER_SPEED),
    );
  });

  it("stages every turn strictly after the one before it", () => {
    const delays = stageDelays(DEMO_SCRIPT);
    expect(delays).toHaveLength(DEMO_SCRIPT.length);
    expect(delays[0]).toBe(0);
    for (let i = 1; i < delays.length; i += 1) {
      expect(delays[i]!, `turn ${i}`).toBeGreaterThan(delays[i - 1]!);
      // Each step is exactly the previous turn plus its read gap — the
      // transcript and the evidence rail share these numbers, so a drifting
      // step would desynchronise them.
      expect(delays[i]! - delays[i - 1]!).toBe(
        typingMs(DEMO_SCRIPT[i - 1]!) + READ_GAP_MS,
      );
    }
  });

  it("finishes the whole loop inside the budget", () => {
    expect(totalMs(DEMO_SCRIPT)).toBeLessThanOrEqual(MAX_TOTAL_MS);
    expect(totalMs(DEMO_SCRIPT)).toBeGreaterThan(0);
    expect(totalMs([])).toBe(0);
  });
});

describe("demo script — citation integrity", () => {
  it("resolves every cited index to a real row of that turn's tool", () => {
    for (const [i, turn] of DEMO_SCRIPT.entries()) {
      if (!turn.cites) continue;
      expect(turn.tool, `turn ${i} cites without a tool call`).toBeDefined();
      expect(turn.cites.length, `turn ${i} cites nothing`).toBeGreaterThan(0);
      for (const index of turn.cites) {
        expect(Number.isInteger(index), `turn ${i} index ${index}`).toBe(true);
        const row = turn.tool!.rows[index];
        expect(row, `turn ${i} cites missing row ${index}`).toBeDefined();
        expect(row!.source.trim()).not.toBe("");
        expect(row!.value.trim()).not.toBe("");
      }
    }
  });

  it("never lets an agent turn quote an amount it did not cite", () => {
    for (const [i, turn] of DEMO_SCRIPT.entries()) {
      if (turn.role !== "agent") continue;
      // Money in this script is always "<digits>.<2 digits>".
      const amounts = turn.text.match(/\d+\.\d{2}/g) ?? [];
      if (amounts.length === 0) continue;
      const cited = (turn.cites ?? [])
        .map((index) => turn.tool?.rows[index])
        .map((row) => `${row?.source ?? ""} ${row?.value ?? ""}`)
        .join(" ");
      for (const amount of amounts) {
        expect(cited, `turn ${i} quotes an unbacked ${amount}`).toContain(amount);
      }
    }
  });

  it("only calls tools the agent package actually defines", () => {
    const real = realToolBlocks();
    // Sanity: the regex still matches the agent's source shape.
    expect(real.has("search_products")).toBe(true);
    expect(real.size).toBeGreaterThan(5);

    for (const [i, turn] of DEMO_SCRIPT.entries()) {
      if (!turn.tool) continue;
      expect(
        real.has(turn.tool.name),
        `turn ${i} calls "${turn.tool.name}", which is not an agent tool`,
      ).toBe(true);
    }
  });

  it("passes only arguments those tools actually accept", () => {
    // A made-up argument advertises a capability the product lacks — the
    // reason `compute_delivery` shows `destination` and not a subtotal: the
    // real tool resolves a zone, it has no order-total input at all.
    const real = realToolBlocks();
    for (const [i, turn] of DEMO_SCRIPT.entries()) {
      if (!turn.tool) continue;
      const schema = inputSchemaOf(real.get(turn.tool.name)!);
      const keys = [...turn.tool.args.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map(
        (m) => m[1]!,
      );
      for (const key of keys) {
        expect(
          new RegExp(`\\b${key}\\s*:`).test(schema),
          `turn ${i}: ${turn.tool.name} has no "${key}" argument`,
        ).toBe(true);
      }
    }
  });

  it("never puts a coupon code on screen", () => {
    // `listActivePromotionSummaries` returns hasCode, never the code value, and
    // the tool description forbids the agent inventing one. A demo that speaks
    // a code shows a behaviour the product is built to prevent.
    const codeLike = /\b[A-Z][A-Z0-9]{4,}\b/;
    for (const [i, turn] of DEMO_SCRIPT.entries()) {
      expect(codeLike.test(turn.text), `turn ${i} speaks a code-like token`).toBe(false);
      for (const row of turn.tool?.rows ?? []) {
        expect(row.source.startsWith("coupons"), `turn ${i} shows a coupons row`).toBe(
          false,
        );
        expect(codeLike.test(row.value), `turn ${i} row prints a code-like token`).toBe(
          false,
        );
      }
    }
  });

  it("keeps the refusal beat, and refuses without citing anything", () => {
    const refusal = DEMO_SCRIPT.find((turn) =>
      turn.text.startsWith("I’m not sure"),
    );
    expect(refusal, "the deliberate refusal beat is the point of the demo").toBeDefined();
    expect(refusal!.role).toBe("agent");
    expect(refusal!.cites).toBeUndefined();
    expect(refusal!.tool?.rows).toEqual([]);
    expect(refusal!.tool?.emptyNote).toBeTruthy();
    // It must offer the handoff, not just decline.
    expect(refusal!.text).toContain("connect you with the team");
  });

  it("alternates customer and agent, starting with the customer", () => {
    expect(DEMO_SCRIPT[0]!.role).toBe("customer");
    for (let i = 1; i < DEMO_SCRIPT.length; i += 1) {
      expect(DEMO_SCRIPT[i]!.role, `turn ${i}`).not.toBe(DEMO_SCRIPT[i - 1]!.role);
    }
    // Only agent turns run tools.
    for (const turn of DEMO_SCRIPT) {
      if (turn.role === "customer") expect(turn.tool).toBeUndefined();
    }
  });
});
