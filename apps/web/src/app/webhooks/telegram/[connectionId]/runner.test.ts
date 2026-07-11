/**
 * Unit test for the channel runner's §11.3 preview extraction — the half of the
 * two-phase order fix that lives in the web wrapper (makeChannelAgentRunner). The
 * DB-backed dispatch/webhook tests exercise the threading with a fake runner, so
 * this covers the real runner's lift of a preview_order result out of the run's
 * tool results (a faithful port of the widget handler's extractPendingOrder). No
 * DB or model: it feeds a synthetic AgentRun.
 */
import { describe, expect, it } from "vitest";
import type { AgentRun } from "@chaty/agent";
import { extractPendingOrder } from "./runner";

function runWith(toolResults: Array<{ toolName: string; output: unknown }>): AgentRun {
  return { buffered: { text: "", toolResults } } as unknown as AgentRun;
}

describe("extractPendingOrder", () => {
  it("lifts a successful preview_order result into a pending order record", () => {
    const run = runWith([
      { toolName: "search_knowledge", output: { hits: [] } },
      {
        toolName: "preview_order",
        output: { ok: true, confirmation_token: "tok-abc", summary: "2× Tee = 24.00 USD", expires_at: 1_800_000_000 },
      },
    ]);
    expect(extractPendingOrder(run)).toEqual({
      token: "tok-abc",
      summary: "2× Tee = 24.00 USD",
      expiresAt: 1_800_000_000,
    });
  });

  it("returns the LAST successful preview when the turn previewed twice", () => {
    const run = runWith([
      { toolName: "preview_order", output: { ok: true, confirmation_token: "tok-1", summary: "v1", expires_at: 1 } },
      { toolName: "preview_order", output: { ok: true, confirmation_token: "tok-2", summary: "v2", expires_at: 2 } },
    ]);
    expect(extractPendingOrder(run)?.token).toBe("tok-2");
  });

  it("ignores a failed preview (ok !== true)", () => {
    const run = runWith([
      { toolName: "preview_order", output: { ok: false, reason: "out_of_stock" } },
    ]);
    expect(extractPendingOrder(run)).toBeUndefined();
  });

  it("ignores a malformed preview (missing/typed-wrong fields)", () => {
    const run = runWith([
      { toolName: "preview_order", output: { ok: true, confirmation_token: "tok", summary: "s" /* no expires_at */ } },
    ]);
    expect(extractPendingOrder(run)).toBeUndefined();
  });

  it("returns undefined when no order was previewed this turn", () => {
    const run = runWith([{ toolName: "search_knowledge", output: { hits: [] } }]);
    expect(extractPendingOrder(run)).toBeUndefined();
  });
});
