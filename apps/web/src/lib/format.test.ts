import { describe, expect, it } from "vitest";
import { isoFromLocalInput, localInputFromIso } from "./format";

describe("datetime-local ⇄ ISO", () => {
  it("round-trips a local wall-clock value", () => {
    const local = "2026-07-20T14:30";
    const iso = isoFromLocalInput(local);
    expect(iso).toMatch(/Z$/); // UTC ISO for the API
    expect(localInputFromIso(iso)).toBe(local);
  });

  it("maps empty/invalid input to null, null ISO to empty string", () => {
    expect(isoFromLocalInput("")).toBeNull();
    expect(isoFromLocalInput("nonsense")).toBeNull();
    expect(localInputFromIso(null)).toBe("");
    expect(localInputFromIso("not-a-date")).toBe("");
  });
});
