import { describe, expect, it } from "vitest";
import { moveItem } from "./media-model";

describe("moveItem", () => {
  const list = ["a", "b", "c", "d"];
  it("moves forward and backward without mutating the input", () => {
    expect(moveItem(list, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveItem(list, 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(list).toEqual(["a", "b", "c", "d"]);
  });
  it("clamps out-of-range targets and ignores no-ops", () => {
    expect(moveItem(list, 1, 99)).toEqual(["a", "c", "d", "b"]);
    expect(moveItem(list, 2, 2)).toEqual(list);
    expect(moveItem(list, -1, 0)).toEqual(list);
  });
});
