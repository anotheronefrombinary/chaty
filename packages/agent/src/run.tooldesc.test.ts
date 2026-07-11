/**
 * resolveToolDesc cache precedence (SPEC §4/§17.2). Pure — no DB, no model.
 *
 * Regression target: before the audit fix, runAgent recomputed the
 * TENANT_TOOL_DESC line with a full active-catalog scan on EVERY message. Now the
 * line is a sync-time cache read from tenant.settings.tool_desc; the catalog is
 * NEVER scanned on the request path when the cache is present. These assertions
 * pin that precedence without a DB (if the cache path were broken, resolveToolDesc
 * would fall through to computeToolDesc — a catalog scan).
 */
import { describe, expect, it } from "vitest";
import type { ToolSet } from "ai";
import { resolveToolDesc, type RunAgentInput } from "./run";

const CACHED = "Filterable attributes: gender · Options: Size · Categories: shoes";

function input(overrides: Partial<RunAgentInput> & { settings?: Record<string, unknown> }): RunAgentInput {
  const { settings, ...rest } = overrides;
  return {
    tenant: { id: "tenant-1", name: "Shop", settings: settings ?? {} },
    conversation: { id: "conv-1" },
    history: [],
    message: "hi",
    mode: "widget",
    ...rest,
  } as RunAgentInput;
}

describe("resolveToolDesc — sync-time cache precedence", () => {
  it("serves the cached line from tenant.settings.tool_desc (no catalog scan)", async () => {
    const desc = await resolveToolDesc(input({ settings: { tool_desc: CACHED } }));
    expect(desc).toBe(CACHED);
  });

  it("an explicit input.toolDesc wins over the settings cache", async () => {
    const desc = await resolveToolDesc(
      input({ toolDesc: "EXPLICIT", settings: { tool_desc: CACHED } }),
    );
    expect(desc).toBe("EXPLICIT");
  });

  it("an injected toolset means the caller owns descriptions → undefined", async () => {
    const desc = await resolveToolDesc(
      input({ toolset: {} as ToolSet, settings: { tool_desc: CACHED } }),
    );
    expect(desc).toBeUndefined();
  });

  it("ignores a blank cached line (does not serve whitespace)", async () => {
    // Blank cache is not a valid line; the resolver must not return it. (With no
    // toolset it would fall back to a products-only recompute — covered by the
    // DB-backed tool-desc suite; here we only assert the blank is rejected.)
    const desc = await resolveToolDesc(input({ settings: { tool_desc: "   " } }));
    expect(desc).not.toBe("   ");
  });
});
