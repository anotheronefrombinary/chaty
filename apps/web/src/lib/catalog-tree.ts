/**
 * Pure category-tree helpers. Every traversal is cycle-proof and capped at
 * depth 6 (SPEC v1.3 §1 belt: corrupted data yields a truncated result, never
 * a hang) — mirror of the server-side recursive-CTE guard.
 */
import type { CategoryNode } from "@/lib/catalog";

export const MAX_CATEGORY_DEPTH = 6;

export interface FlatCategory {
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
  position: number;
  depth: number;
  source: CategoryNode["source"];
  productCount: number;
}

/** DFS flatten in server order (children arrive position-sorted). */
export function flattenTree(tree: CategoryNode[]): FlatCategory[] {
  const out: FlatCategory[] = [];
  const visited = new Set<string>();
  function walk(nodes: CategoryNode[], depth: number) {
    if (depth >= MAX_CATEGORY_DEPTH) return;
    for (const node of nodes) {
      if (visited.has(node.id)) continue; // cycle belt
      visited.add(node.id);
      out.push({
        id: node.id,
        name: node.name,
        slug: node.slug,
        parentId: node.parentId,
        position: node.position,
        depth,
        source: node.source,
        productCount: node.productCount,
      });
      walk(node.children, depth + 1);
    }
  }
  walk(tree, 0);
  return out;
}

/** All ids strictly below `id` (used to forbid reparenting into own subtree). */
export function descendantIds(tree: CategoryNode[], id: string): Set<string> {
  const out = new Set<string>();
  const visited = new Set<string>();
  function find(nodes: CategoryNode[]): CategoryNode | null {
    for (const node of nodes) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      if (node.id === id) return node;
      const hit = find(node.children);
      if (hit) return hit;
    }
    return null;
  }
  const root = find(tree);
  if (!root) return out;
  const stack = [...root.children];
  let guard = 0;
  while (stack.length > 0 && guard < 10_000) {
    guard += 1;
    const node = stack.pop()!;
    if (out.has(node.id) || node.id === id) continue;
    out.add(node.id);
    stack.push(...node.children);
  }
  return out;
}

/** "Parent > Child" breadcrumb from a flattened tree; "" when unknown. */
export function categoryPathLabel(flat: FlatCategory[], id: string): string {
  const byId = new Map(flat.map((f) => [f.id, f]));
  const parts: string[] = [];
  let cursor = byId.get(id);
  let guard = 0;
  while (cursor && guard < MAX_CATEGORY_DEPTH) {
    guard += 1;
    parts.unshift(cursor.name);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return parts.join(" > ");
}
