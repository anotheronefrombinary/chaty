import { describe, expect, it } from "vitest";
import type { CategoryNode } from "./catalog";
import { categoryPathLabel, descendantIds, flattenTree } from "./catalog-tree";

function node(
  id: string,
  name: string,
  children: CategoryNode[] = [],
  extra: Partial<CategoryNode> = {},
): CategoryNode {
  return {
    id,
    name,
    slug: name.toLowerCase(),
    parentId: null,
    position: 0,
    description: null,
    imageUrl: null,
    source: "manual",
    productCount: 0,
    children,
    ...extra,
  };
}

const TREE: CategoryNode[] = [
  node("a", "Apparel", [
    node("a1", "Shoes", [node("a1x", "Kids Shoes", [], { parentId: "a1" })], {
      parentId: "a",
    }),
    node("a2", "Hats", [], { parentId: "a", position: 1 }),
  ]),
  node("b", "Books", [], { position: 1 }),
];

describe("flattenTree", () => {
  it("emits DFS order with depth", () => {
    const flat = flattenTree(TREE);
    expect(flat.map((f) => f.id)).toEqual(["a", "a1", "a1x", "a2", "b"]);
    expect(flat.map((f) => f.depth)).toEqual([0, 1, 2, 1, 0]);
  });

  it("is cycle-proof and depth-capped: a corrupted self-nested tree terminates at depth 6", () => {
    // Build a node that (corruptly) contains itself as a child.
    const evil = node("evil", "Evil");
    (evil.children as CategoryNode[]).push(evil);
    const flat = flattenTree([evil]);
    expect(flat.length).toBeLessThanOrEqual(6);
    expect(flat[0]!.id).toBe("evil");
  });
});

describe("descendantIds", () => {
  it("collects the full subtree, excluding the node itself", () => {
    expect([...descendantIds(TREE, "a")].sort()).toEqual(["a1", "a1x", "a2"]);
    expect(descendantIds(TREE, "b").size).toBe(0);
    expect(descendantIds(TREE, "missing").size).toBe(0);
  });
});

describe("categoryPathLabel", () => {
  it("renders 'Parent > Child' paths", () => {
    const flat = flattenTree(TREE);
    expect(categoryPathLabel(flat, "a1x")).toBe("Apparel > Shoes > Kids Shoes");
    expect(categoryPathLabel(flat, "b")).toBe("Books");
    expect(categoryPathLabel(flat, "missing")).toBe("");
  });
});
