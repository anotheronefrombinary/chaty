import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FLYWHEEL,
  FORCED_RETRIEVAL,
  GROUNDING_MECHANISMS,
  GUARD_ALSO_CHECKED,
  GUARD_DRAFT_ACCEPTED,
  GUARD_DRAFT_REJECTED,
  GUARD_ROWS,
  GUARD_VIOLATION_DETAILS,
  TRUTH_BOUNDARY,
  amountSegments,
  connectorLinks,
} from "./grounding";

/**
 * The grounding band shows the machinery, so the machinery is what it is tested
 * against — the real agent sources on disk, never a copied list. Rename a tool,
 * a guard violation code or the forced-retrieval constraint in
 * `packages/agent` and this fails, instead of the homepage advertising a
 * mechanism the product no longer has.
 */

const AGENT = (file: string) =>
  fileURLToPath(new URL(`../../../../../packages/agent/src/${file}`, import.meta.url));
const CHECKS_SOURCE = AGENT("guards/checks.ts");
const RUN_SOURCE = AGENT("run.ts");
const TOOLS_SOURCE = AGENT("tools/index.ts");

/** Each tool's source block, keyed by its name in `makeTools()`. */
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

function inputSchemaOf(block: string): string {
  const start = block.indexOf("inputSchema:");
  const end = block.indexOf("execute:", start);
  return start === -1 ? "" : block.slice(start, end === -1 ? undefined : end);
}

const TOOL_CALLS = [
  FORCED_RETRIEVAL.tool,
  FLYWHEEL.miss.tool,
] as const;

describe("grounding band — mechanisms", () => {
  it("names four distinct mechanisms with unique DOM ids", () => {
    expect(GROUNDING_MECHANISMS).toHaveLength(4);
    const kinds = GROUNDING_MECHANISMS.map((m) => m.kind);
    expect(new Set(kinds).size).toBe(4);
    const ids = GROUNDING_MECHANISMS.map((m) => m.id);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^[a-z-]+$/);
  });

  it("keeps the run-loop order: boundary → retrieval → guards → flywheel", () => {
    expect(GROUNDING_MECHANISMS.map((m) => m.kind)).toEqual([
      "boundary",
      "retrieval",
      "guards",
      "flywheel",
    ]);
  });
});

describe("grounding band — the truth boundary", () => {
  it("shows exactly one thing that is NOT in context", () => {
    const out = TRUTH_BOUNDARY.filter((item) => !item.inContext);
    expect(out).toHaveLength(1);
    expect(out[0]!.text.toLowerCase()).toContain("model's own knowledge");
    expect(TRUTH_BOUNDARY.filter((item) => item.inContext).length).toBeGreaterThan(2);
  });

  it("never claims a value is in the prompt — the tenant block carries names only", () => {
    // `renderSystemPrompt` renders fact KEYS and filter names, never fact values
    // or prices. A digit in an in-context line would be a fabricated claim about
    // the prompt itself.
    for (const item of TRUTH_BOUNDARY) {
      expect(item.text, item.text).not.toMatch(/\d/);
    }
  });
});

describe("grounding band — forced retrieval", () => {
  it("only calls tools the agent package actually defines", () => {
    const real = realToolBlocks();
    expect(real.has("search_knowledge")).toBe(true);
    expect(real.size).toBeGreaterThan(5);
    for (const call of TOOL_CALLS) {
      expect(real.has(call.name), `"${call.name}" is not an agent tool`).toBe(true);
    }
  });

  it("passes only arguments those tools accept", () => {
    const real = realToolBlocks();
    for (const call of TOOL_CALLS) {
      const schema = inputSchemaOf(real.get(call.name)!);
      const keys = [...call.args.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map(
        (m) => m[1]!,
      );
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(
          new RegExp(`\\b${key}\\s*:`).test(schema),
          `${call.name} has no "${key}" argument`,
        ).toBe(true);
      }
    }
  });

  it("quotes the forced-retrieval constraint the run loop really applies", () => {
    const run = readFileSync(RUN_SOURCE, "utf8");
    expect(run).toContain('toolChoice: "required"');
    expect(run).toContain("prepareStep");
    expect(FORCED_RETRIEVAL.constraint).toContain("prepareStep");
    expect(FORCED_RETRIEVAL.constraint).toContain('toolChoice: "required"');
  });

  it("shows three scored rows, and the raw result mirrors the tool's shape", () => {
    expect(FORCED_RETRIEVAL.rows).toHaveLength(3);
    let previous = Number.POSITIVE_INFINITY;
    for (const row of FORCED_RETRIEVAL.rows) {
      expect(row.score).toMatch(/^0\.\d{3}$/);
      const score = Number(row.score);
      expect(score, "scores must be shown in ranked order").toBeLessThan(previous);
      previous = score;
      expect(row.title.trim()).not.toBe("");
      expect(row.content.trim()).not.toBe("");
    }
    // search_knowledge returns { found, chunks: [{content, title, url, score}] }.
    expect(FORCED_RETRIEVAL.rawResult.found).toBe(true);
    for (const chunk of FORCED_RETRIEVAL.rawResult.chunks) {
      expect(Object.keys(chunk).sort()).toEqual(["content", "score", "title", "url"]);
    }
  });
});

describe("grounding band — the guards", () => {
  it("uses violation codes that exist verbatim in guards/checks.ts", () => {
    const checks = readFileSync(CHECKS_SOURCE, "utf8");
    const codes = [
      ...amountSegments(GUARD_DRAFT_REJECTED).map((s) => s.violation!),
      ...GUARD_ALSO_CHECKED.map((entry) => entry.code),
      ...Object.keys(GUARD_VIOLATION_DETAILS),
    ];
    expect(codes.length).toBeGreaterThan(4);
    for (const code of codes) {
      expect(checks, `${code} is not a real §16.4 violation code`).toContain(
        `violation: "${code}"`,
      );
    }
  });

  it("traces every amount of the accepted draft to a row that carries it", () => {
    const amounts = amountSegments(GUARD_DRAFT_ACCEPTED);
    expect(amounts.length).toBeGreaterThan(1);
    for (const amount of amounts) {
      expect(amount.violation, `${amount.text} is accepted, so it has no code`).toBeUndefined();
      const row = GUARD_ROWS.find((r) => r.id === amount.tracesTo);
      expect(row, `${amount.text} points at no row`).toBeDefined();
      const digits = amount.text.match(/\d+\.\d{2}/)?.[0];
      expect(digits, `${amount.text} is not a money amount`).toBeDefined();
      expect(row!.value, `${amount.text} is not in ${row!.source}`).toContain(digits!);
    }
  });

  it("leaves every amount of the rejected draft backed by nothing at all", () => {
    const amounts = amountSegments(GUARD_DRAFT_REJECTED);
    expect(amounts.length).toBeGreaterThan(1);
    const universe = GUARD_ROWS.map((row) => `${row.source} ${row.value}`).join(" ");
    for (const amount of amounts) {
      expect(amount.tracesTo, `${amount.text} must terminate in nothing`).toBeNull();
      expect(amount.violation, `${amount.text} needs a violation code`).toBeTruthy();
      const number = amount.text.match(/\d+(\.\d{2})?/)?.[0];
      expect(number).toBeDefined();
      // The whole demonstration: this number is in NO row. If a future edit made
      // it appear in one, the drawing would be a lie.
      expect(universe, `${amount.text} is present in a row`).not.toContain(number!);
    }
  });

  it("quotes each violation detail in the shape the guard emits", () => {
    for (const amount of amountSegments(GUARD_DRAFT_REJECTED)) {
      const detail = GUARD_VIOLATION_DETAILS[amount.violation!];
      expect(detail, `${amount.violation} has no detail`).toBeTruthy();
      const number = amount.text.match(/\d+(\.\d{2})?/)![0];
      expect(detail).toContain(number);
    }
  });

  it("derives one connector per amount, toned by whether it lands", () => {
    expect(connectorLinks(GUARD_DRAFT_ACCEPTED)).toEqual(
      amountSegments(GUARD_DRAFT_ACCEPTED).map((s) => ({
        from: s.id,
        to: s.tracesTo,
        tone: "brand",
      })),
    );
    expect(connectorLinks(GUARD_DRAFT_REJECTED)).toEqual(
      amountSegments(GUARD_DRAFT_REJECTED).map((s) => ({
        from: s.id,
        to: null,
        tone: "destructive",
      })),
    );
  });

  it("gives every connector endpoint a unique DOM id", () => {
    const ids = [
      ...GUARD_ROWS.map((row) => row.id),
      ...amountSegments(GUARD_DRAFT_ACCEPTED).map((s) => s.id),
      ...amountSegments(GUARD_DRAFT_REJECTED).map((s) => s.id),
      GUARD_DRAFT_ACCEPTED.id,
      GUARD_DRAFT_REJECTED.id,
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("never puts a coupon code on screen", () => {
    // Code VALUES never leave the server (`get_active_promotions` returns
    // hasCode only) — a band that printed one would demonstrate a behaviour the
    // product is built to prevent.
    const codeLike = /\b[A-Z][A-Z0-9]{4,}\b/;
    const surfaces = [
      ...GUARD_ROWS.map((row) => `${row.source} ${row.value}`),
      ...[GUARD_DRAFT_ACCEPTED, GUARD_DRAFT_REJECTED].map((draft) =>
        draft.segments.map((s) => s.text).join(""),
      ),
    ];
    for (const surface of surfaces) {
      expect(codeLike.test(surface), surface).toBe(false);
    }
  });
});

describe("grounding band — the flywheel", () => {
  it("starts from an honest miss and ends in an owner-written draft", () => {
    expect(FLYWHEEL.miss.result).toContain("found: false");
    expect(FLYWHEEL.miss.reply.toLowerCase()).toContain("not sure");
    expect(FLYWHEEL.cluster.examples.length).toBeGreaterThan(1);
    expect(FLYWHEEL.cluster.askCount).toBeGreaterThan(
      FLYWHEEL.cluster.examples.length,
    );
    // The draft NEVER carries a model-written answer (§16.1): the documents do
    // not answer it by definition, so a generated answer would be a guess.
    expect(FLYWHEEL.answerNote.toLowerCase()).toContain("owner writes the answer");
  });

  it("shows the status the faq_drafts table actually upserts", () => {
    const schema = readFileSync(
      fileURLToPath(new URL("../../../../../packages/db/src/schema.ts", import.meta.url)),
      "utf8",
    );
    expect(schema).toContain("faq_drafts");
    expect(schema).toContain('.default("pending")');
    expect(FLYWHEEL.cluster.status).toBe("pending");
  });
});
