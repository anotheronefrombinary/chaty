# Catalog Parity v1.3 — Plan B (Frontend / Products UX) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the minimal products dialog-UI with a full catalog admin — revamped /products list (filters/sort/bulk), a full-page product editor (Media, Organization, Pricing, Inventory, Shipping, Variants, Related, SEO, Attributes, Translations cards), managers for categories / brands / promotions, and the CSV/nav/banner sweep — consuming the §6 API surface Plan A shipped, styled strictly per DESIGN.md.

**Architecture:** All HTTP shapes live in typed client modules (`apps/web/src/lib/products.ts`, new `lib/catalog.ts`, `lib/translations.ts`, `lib/promotions.ts`) — components consume ONLY those modules, so any field-name drift against Plan A's shipped routes is fixed in one file per entity (and the payload types are imported from `@chaty/core`, so `typecheck` itself catches request-shape drift). The editor is ONE react-hook-form (zod v4 resolver) whose complete schema + payload builders land in Task 2; later tasks only add card components that register fields on that form. Media/gallery is form state (saved via PATCH `images[]`); Relations and Translations are direct mutations (edit mode only). Pure logic (tree flatten, price display, matrix generation, promo summaries, datetime conversion) is extracted into `.ts` modules with colocated vitest tests — the web vitest config only includes `src/**/*.test.ts` (node env, no DOM), so component tests here means pure-logic tests, per repo convention.

**Tech Stack:** Next 16.2.10 App Router (typedRoutes on — cast new paths `as Route`, the repo's existing idiom), React 19, react-hook-form 7.81 + @hookform/resolvers 5.4 + zod 4.4.3, @tanstack/react-query 5.101, @tanstack/react-table 8.21, lucide-react, sonner, Tailwind 4 tokens from `globals.css`. **No new dependencies** — drag-reorder is hand-rolled HTML5 DnD + keyboard buttons; date pickers are styled native `<input type="datetime-local">`.

## Global Constraints

- Iron rules (CLAUDE.md / SPEC §3) apply. This plan touches ONLY `apps/web/src/**` (components, lib, app pages) — no packages/*, no API route changes (Plan A owns them), no root configs.
- **Plan B starts ONLY after Plan A's final task is committed.** Every task may assume the §6 API surface exists exactly as specced (routes listed in the Contract Reference below). Do not stub or mock any §6 route.
- **Never run `docker compose ... down -v`** with the base compose file. The box `.env` points at the LIVE prod DB. **The web unit suite is DB-backed** (`apps/web/vitest.config.ts` loads `/var/chaty/.env`), so running it bare writes throwaway rows into prod. Every web-suite `Run:` in this plan carries the override prefix below — the `DATABASE_URL` + `DATABASE_URL_OPS` swap to `chaty_test` is MANDATORY (shell env wins over the packages' `.env` loaders):

  ```bash
  DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
  DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
  EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
  pnpm --filter @chaty/web test
  ```

  Run `pnpm test:isolation` once before the first web-suite run of the plan (its globalSetup applies Plan A's pending migrations to `chaty_test`).
- **NEVER run `pnpm dev` in any task.** Browser smoke-testing is the orchestrator's job, at the END of the plan, on :3100 against `chaty_test` (Task 10 prints the exact command for the orchestrator; prod `next start` owns :3000 on this box, and a bare `pnpm dev` would write into the live DB).
- Do not run `pnpm add/install/dlx`; do not edit any `package.json`. No new dependencies exist or are needed.
- `pnpm --filter @chaty/web typecheck` must pass before every commit.
- zod is v4 (`z.strictObject`, `z.uuid()`, `z.url()`, `{ error: … }` messages) — not v3 idioms.
- Component tests are colocated pure-logic tests: `src/**/*.test.ts` next to the module (the vitest include pattern; `.test.tsx` files are NOT picked up — do not write DOM tests).
- **Baselines:** before Task 1, run the web suite once with the prefix above and record the passing count (post-Plan-A it is ≥ 208; the exact number depends on Plan A). Every later run must be ≥ that baseline plus the tests this plan has added so far. Full-suite gates (`pnpm test:isolation`, build) run in Task 10.
- Money is `numeric(12,2)` strings end-to-end. The UI never does float arithmetic on prices AND never selects or derives a displayed price range client-side: the list/detail min–max is the SERVER-computed per-product `priceRange` (Plan A canonical §6, §2/§7 effective-now) and per-variant `effectivePrice`/`onSale`, rendered verbatim (Plan A owns all money math — effective prices, adjustments, totals — the UI only displays). The `moneyCents` integer-cents parser (Task 1) is retained as a utility for non-money integer comparisons only.
- DESIGN.md is the brand contract, enforced in every component: **flat** (1px `border-border` + surface step, zero box-shadows), **one filled accent action per view** (`Button variant="brand"` — everything else `default`/`outline`/`ghost`), `tabular-nums`/mono for every meaningful number, warm neutrals, `focus-visible:ring-2 focus-visible:ring-ring` on every interactive element, loading skeletons (`Skeleton`), empty states with guidance, `prefers-reduced-motion` already globally guarded, mobile-responsive (tables get `overflow-x-auto`, toolbars wrap).
- Subagents commit per task on the current branch (the orchestrator reviews between tasks); commit messages end with `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.
- **Deploy is NOT part of this plan.** Build + restart happen after review, by the user/orchestrator.

## Contract Reference — the §6 surface this UI consumes (shipped by Plan A)

| Route | Used by |
|---|---|
| `GET/POST /api/admin/categories`, `PATCH/DELETE /api/admin/categories/[id]` | filters, Organization card, categories manager |
| `GET/POST /api/admin/brands`, `PATCH/DELETE /api/admin/brands/[id]` | filters, Organization card, brands manager |
| `GET/POST /api/admin/product-tags`, `DELETE /api/admin/product-tags/[id]` | filters, Organization card |
| `GET/POST /api/admin/promotions`, `PATCH/DELETE /api/admin/promotions/[id]` | promotions manager |
| `GET /api/admin/products` (+ filters `status, categoryId, brandId, tagId, stock, source` and sort params), `GET/PATCH/DELETE /api/admin/products/[id]`, `POST /api/admin/products` | list + editor (GET-by-id already exists on disk — verified in `apps/web/src/app/api/admin/products/[id]/route.ts`) |
| `POST /api/admin/products/images` (multipart `file`; 503 `uploads_not_configured` when the `UPLOADS_S3_*` gate is off; returns `{ url }`) | Media card |
| `GET /api/admin/uploads/config` → `{ productImages: boolean }` (side-effect-free gate probe; no rate-limit consumption) | Media card (editor-mount probe) |
| `GET/PUT/DELETE /api/admin/translations` (GET → `{ translations }`; PUT body `{ locale, field, text }`; DELETE `?…&locale=&field=`), `POST /api/admin/translate/preview` | Translations card |
| `PATCH /api/admin/tenant` (settings gains `locales`) | Translations card locale editor |

**Contract-reconciliation rule (applies to every task):** the spec fixes routes and semantics but not every envelope key. Each task's first implementation step names the shipped Plan A files to read (route + core schema) and requires aligning the lib module's field names to them — components never touch wire shapes directly. Payload types for products come from `@chaty/core/products` (`CreateProductInput`/`UpdateProductInput` — Plan A extended these zod schemas, so `typecheck` fails loudly on any drift in `form-model.ts`). Where this plan had to assume a key name, the assumption is marked `// RECONCILE:` in the code and listed in the task's Step 1.

---

### Task 1: Catalog client layer + revamped /products list (filters, sort, bulk, source badges)

**Files:**
- Create: `apps/web/src/lib/catalog.ts` (categories/brands/product-tags client API + types)
- Create: `apps/web/src/lib/catalog-tree.ts` (pure tree helpers)
- Create: `apps/web/src/lib/catalog-tree.test.ts`
- Modify: `apps/web/src/lib/products.ts` (extended types, list filters/sort, display helpers)
- Create: `apps/web/src/lib/products-view.test.ts`
- Create: `apps/web/src/components/ui/checkbox.tsx` (styled native checkbox — none exists yet)
- Create: `apps/web/src/components/products/catalog-nav.tsx` (secondary nav tabs)
- Create: `apps/web/src/components/products/products-toolbar.tsx`
- Create: `apps/web/src/components/products/bulk-bar.tsx`
- Create: `apps/web/src/components/products/archive-dialog.tsx`
- Modify: `apps/web/src/components/products/products-table.tsx` (full rewrite)
- Modify: `apps/web/src/components/products/products-client.tsx` (full rewrite)

**Interfaces:**
- Consumes: Plan A's list/taxonomy routes (Contract Reference); existing `apiFetch`/`ApiError` (`@/lib/api`), `formatPriceRange`/`formatRelativeTime` (`@/lib/format`), UI primitives (`Badge`, `Button`, `Card`, `Dialog`, `DropdownMenu`, `Input`, `Select`, `Skeleton`, `Table`).
- Produces (later tasks rely on these exact names):
  - `lib/catalog.ts`: `CategoryNode`, `listCategories(): Promise<{ tree: CategoryNode[] }>`, `createCategory(input: CategoryInput): Promise<CategoryNode>`, `patchCategory(id, patch: CategoryPatch)`, `deleteCategory(id)`, `Brand`, `listBrands(): Promise<{ items: Brand[] }>`, `createBrand(input: BrandInput): Promise<Brand>`, `patchBrand(id, patch)`, `deleteBrand(id)`, `ProductTag`, `listProductTags(): Promise<{ items: ProductTag[] }>`, `createProductTag(name: string): Promise<ProductTag>`, `deleteProductTag(id)`.
  - `lib/catalog-tree.ts`: `FlatCategory`, `flattenTree(tree: CategoryNode[]): FlatCategory[]` (DFS, cycle-proof, depth ≤ 6), `descendantIds(tree, id): Set<string>`, `categoryPathLabel(flat: FlatCategory[], id: string): string`.
  - `lib/products.ts`: `ProductStatus`, `AdminProduct`/`AdminVariant` extended with every v1.3 column (exact shapes below), `ProductListParams` with `status/categoryId/brandId/tagId/stock/source/sort/dir`, `buildProductListQuery(params): URLSearchParams`, `moneyCents(s: string): number | null`, `displayPriceRange(product): { min: string | null; max: string | null; onSale: boolean }`, `stockSummary(product): { label: string; tone: "ok" | "out" | "muted" }`, `setProductStatus(id, status): Promise<AdminProduct>`, `SOURCE_LABELS`.
  - Components: `<CatalogNav />`, `<Checkbox />`, `<ProductsToolbar filters onChange …/>`, `<BulkBar />`, `<ArchiveDialog />`, rewritten `<ProductsTable />`.

- [ ] **Step 1: Reconcile assumed wire shapes against the shipped Plan A code**

Read, and note the exact response keys of: `apps/web/src/app/api/admin/categories/route.ts` (tree envelope — this plan assumes `{ tree: CategoryNode[] }` with `children` nesting and a `productCount` per node), `apps/web/src/app/api/admin/brands/route.ts` and `.../product-tags/route.ts` (assumed `{ items: [...] }`), `apps/web/src/app/api/admin/products/route.ts` + the extended `listProductsQuerySchema` in `packages/core/src/products/service.ts` (assumed query params `status`, `categoryId`, `brandId`, `tagId`, `stock` (`in_stock|out_of_stock`), `source`, `sort` (`name|price|updated`), `dir` (`asc|desc`)), and the list-item serializer (assumed `AdminProduct` shape in Step 4, incl. per-variant `effectivePrice`/`onSale` — §2 requires admin lists to render effective-now prices computed at read time). If any key differs, use the shipped name in `lib/catalog.ts`/`lib/products.ts` (and only there). Do the same for `source` values: the DB default is `manual` and CSV imports stamp `manual`; sync stamps `woocommerce|shopify|cscart`.

- [ ] **Step 2: Write the failing pure-logic tests**

Create `apps/web/src/lib/catalog-tree.test.ts`:

```ts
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
```

Create `apps/web/src/lib/products-view.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  buildProductListQuery,
  displayPriceRange,
  moneyCents,
  stockSummary,
  type AdminProduct,
  type AdminVariant,
} from "./products";

function variant(over: Partial<AdminVariant>): AdminVariant {
  return {
    id: "v1",
    productId: "p1",
    sku: null,
    optionValues: {},
    price: "10.00",
    compareAtPrice: null,
    salePrice: null,
    saleStartsAt: null,
    saleEndsAt: null,
    barcode: null,
    weightG: null,
    lengthMm: null,
    widthMm: null,
    heightMm: null,
    backorderPolicy: null,
    tiers: [],
    effectivePrice: null,
    onSale: false,
    currency: "GEL",
    stockStatus: "unknown",
    stockQty: null,
    imageUrl: null,
    externalId: null,
    active: true,
    updatedAt: "2026-07-14T00:00:00.000Z",
    ...over,
  };
}

function product(variants: AdminVariant[]): AdminProduct {
  return {
    id: "p1",
    name: "P",
    description: null,
    brand: null,
    brandId: null,
    category: null,
    categories: [],
    tags: [],
    images: [],
    relations: [],
    productType: "simple",
    options: [],
    attributes: {},
    imageUrl: null,
    url: null,
    active: true,
    status: "active",
    source: "manual",
    externalId: null,
    priceMin: null,
    priceMax: null,
    currency: "GEL",
    slug: null,
    metaTitle: null,
    metaDescription: null,
    minOrderQty: null,
    maxOrderQty: null,
    qtyStep: null,
    soldIndividually: false,
    requiresShipping: true,
    virtual: false,
    externalUrl: null,
    externalButtonText: null,
    ratingAvg: null,
    ratingCount: null,
    priceRange: null,
    updatedAt: "2026-07-14T00:00:00.000Z",
    variants,
  };
}

describe("moneyCents", () => {
  it("parses numeric(12,2) strings as integer cents without float math", () => {
    expect(moneyCents("12.34")).toBe(1234);
    expect(moneyCents("0.05")).toBe(5);
    expect(moneyCents("1000")).toBe(100000);
    expect(moneyCents("1.5")).toBe(150);
    expect(moneyCents("abc")).toBeNull();
    expect(moneyCents("")).toBeNull();
    expect(moneyCents("1.234")).toBeNull();
  });
});

describe("displayPriceRange", () => {
  it("renders the server-computed priceRange and folds onSale over active variants", () => {
    const p = product([
      variant({ id: "v1", price: "20.00", effectivePrice: "15.00", onSale: true }),
      variant({ id: "v2", price: "30.00", effectivePrice: "30.00" }),
    ]);
    p.priceRange = { min: "15.00", max: "30.00" };
    expect(displayPriceRange(p)).toEqual({
      min: "15.00",
      max: "30.00",
      onSale: true,
    });
  });

  it("ignores an inactive variant's sale flag when folding onSale", () => {
    const p = product([
      variant({ id: "v1", price: "20.00", effectivePrice: "20.00" }),
      variant({ id: "v2", price: "5.00", effectivePrice: "5.00", active: false, onSale: true }),
    ]);
    p.priceRange = { min: "20.00", max: "20.00" };
    expect(displayPriceRange(p)).toEqual({
      min: "20.00",
      max: "20.00",
      onSale: false,
    });
  });

  it("renders nulls when the server returns no range (no priced active variants)", () => {
    const p = product([]);
    p.priceRange = null;
    expect(displayPriceRange(p)).toEqual({
      min: null,
      max: null,
      onSale: false,
    });
  });
});

describe("stockSummary", () => {
  it("sums tracked quantities across active variants (integer arithmetic)", () => {
    const p = product([
      variant({ id: "v1", stockQty: 3, stockStatus: "in_stock" }),
      variant({ id: "v2", stockQty: 4, stockStatus: "in_stock" }),
    ]);
    expect(stockSummary(p)).toEqual({ label: "7 in stock", tone: "ok" });
  });

  it("reports out of stock and untracked states", () => {
    expect(
      stockSummary(product([variant({ stockQty: 0, stockStatus: "out_of_stock" })])),
    ).toEqual({ label: "Out of stock", tone: "out" });
    expect(stockSummary(product([variant({})]))).toEqual({
      label: "Not tracked",
      tone: "muted",
    });
  });
});

describe("buildProductListQuery", () => {
  it("serializes only set filters, always page/pageSize", () => {
    const qs = buildProductListQuery({
      page: 2,
      pageSize: 20,
      search: "boots",
      status: "active",
      categoryId: "c1",
      brandId: "b1",
      tagId: "t1",
      stock: "in_stock",
      source: "woocommerce",
      sort: "price",
      dir: "desc",
    });
    expect(qs.get("page")).toBe("2");
    expect(qs.get("search")).toBe("boots");
    expect(qs.get("status")).toBe("active");
    expect(qs.get("sort")).toBe("price");
    expect(qs.get("dir")).toBe("desc");
  });

  it("omits empty filters entirely", () => {
    const qs = buildProductListQuery({ page: 1, pageSize: 20 });
    expect([...qs.keys()].sort()).toEqual(["page", "pageSize"]);
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run:
```bash
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test -- catalog-tree products-view
```
Expected: FAIL — `./catalog-tree` and the new `lib/products.ts` exports do not exist yet.

- [ ] **Step 4: Create `apps/web/src/lib/catalog.ts`**

```ts
/**
 * Client contract for the v1.3 catalog taxonomy routes (SPEC v1.3 §6):
 *   GET/POST   /api/admin/categories        PATCH/DELETE /api/admin/categories/:id
 *   GET/POST   /api/admin/brands            PATCH/DELETE /api/admin/brands/:id
 *   GET/POST   /api/admin/product-tags      DELETE       /api/admin/product-tags/:id
 * Components consume ONLY this module — wire-shape drift is fixed here.
 */
import { apiFetch } from "@/lib/api";

export type CatalogSource = "manual" | "woocommerce" | "shopify" | "cscart";

export interface CategoryNode {
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
  position: number;
  description: string | null;
  imageUrl: string | null;
  source: CatalogSource;
  /** RECONCILE: products linked to THIS node (not the subtree) — §7 tree manager. */
  productCount: number;
  children: CategoryNode[];
}

export interface CategoryInput {
  name: string;
  parentId?: string | null;
  description?: string | null;
  imageUrl?: string | null;
}

export interface CategoryPatch {
  name?: string;
  parentId?: string | null;
  position?: number;
  description?: string | null;
  imageUrl?: string | null;
}

export function listCategories(): Promise<{ tree: CategoryNode[] }> {
  // RECONCILE: envelope key `tree` per Plan A's GET (tree) route.
  return apiFetch<{ tree: CategoryNode[] }>("/api/admin/categories");
}

export function createCategory(input: CategoryInput): Promise<CategoryNode> {
  return apiFetch<CategoryNode>("/api/admin/categories", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function patchCategory(
  id: string,
  patch: CategoryPatch,
): Promise<CategoryNode> {
  return apiFetch<CategoryNode>(
    `/api/admin/categories/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}

/** Runs the full §1 delete semantics server-side (reparent children, re-elect primaries…). */
export function deleteCategory(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/categories/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export interface Brand {
  id: string;
  name: string;
  slug: string;
  logoUrl: string | null;
  description: string | null;
  source: CatalogSource;
}

export interface BrandInput {
  name: string;
  logoUrl?: string | null;
  description?: string | null;
}

export function listBrands(): Promise<{ items: Brand[] }> {
  return apiFetch<{ items: Brand[] }>("/api/admin/brands");
}

export function createBrand(input: BrandInput): Promise<Brand> {
  return apiFetch<Brand>("/api/admin/brands", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function patchBrand(id: string, patch: BrandInput): Promise<Brand> {
  return apiFetch<Brand>(`/api/admin/brands/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteBrand(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/brands/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export interface ProductTag {
  id: string;
  name: string;
  slug: string;
}

export function listProductTags(): Promise<{ items: ProductTag[] }> {
  return apiFetch<{ items: ProductTag[] }>("/api/admin/product-tags");
}

export function createProductTag(name: string): Promise<ProductTag> {
  return apiFetch<ProductTag>("/api/admin/product-tags", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export function deleteProductTag(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/product-tags/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}
```

- [ ] **Step 5: Create `apps/web/src/lib/catalog-tree.ts`**

```ts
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
```

- [ ] **Step 6: Extend `apps/web/src/lib/products.ts`**

Replace the types/params/helpers section with the following. Keep: the file header, the type-only `@chaty/core` imports, `ProductOption`, `ProductListResponse`, the API-call functions (`createProduct`/`updateProduct`/`deactivateProduct`/`importProductsCsv`), and the whole CSV block (it changes in Task 10). DELETE `variantPriceRange` — its two call sites (`products-table.tsx`, and none other; verify with grep in Step 14) are rewritten this task. Concretely:

6a. Replace the existing `ProductType`/`StockStatus` type aliases AND the `AdminVariant`/`AdminProduct` interfaces (keeping `ProductOption` between them) with:

```ts
export type ProductType = "simple" | "variable" | "external";
export type StockStatus = "in_stock" | "out_of_stock" | "unknown";
export type ProductStatus = "draft" | "active" | "archived";
export type BackorderPolicy = "deny" | "allow";
export type RelationType =
  | "upsell"
  | "cross_sell"
  | "related"
  | "grouped_child"
  | "bundle_item";

export interface PriceTier {
  minQty: number;
  unitPrice: string;
}

export interface ProductImage {
  id?: string;
  url: string;
  alt: string | null;
  position: number;
  variantId: string | null;
}

export interface ProductCategoryLink {
  id: string;
  name: string;
  isPrimary: boolean;
}

export interface ProductTagLink {
  id: string;
  name: string;
}

export interface ProductRelation {
  relation: RelationType;
  relatedProductId: string;
  /** Target product name — serialized by the admin product GET (Plan A canonical §6). */
  relatedProductName: string;
  source: string;
  position: number;
  /** null except bundle_item (Plan A canonical §6). */
  qty: number | null;
}

export interface AdminVariant {
  id: string;
  productId: string;
  sku: string | null;
  /** {"size":"m"} — keys/values normalized by the service on write. */
  optionValues: Record<string, string>;
  price: string;
  compareAtPrice: string | null;
  salePrice: string | null;
  saleStartsAt: string | null;
  saleEndsAt: string | null;
  barcode: string | null;
  weightG: number | null;
  lengthMm: number | null;
  widthMm: number | null;
  heightMm: number | null;
  /** null = inherit the tenant allow_backorders setting (SPEC v1.3 §1). */
  backorderPolicy: BackorderPolicy | null;
  tiers: PriceTier[];
  /** Server-computed effective-now unit price (effectiveUnitPrice at qty 1) — Plan A canonical §6; render, never recompute. */
  effectivePrice: string | null;
  onSale: boolean;
  currency: string;
  stockStatus: StockStatus;
  stockQty: number | null;
  imageUrl: string | null;
  externalId: string | null;
  active: boolean;
  updatedAt: string;
}

export interface AdminProduct {
  id: string;
  name: string;
  description: string | null;
  /** Denormalized backcompat columns — display-only (§1). */
  brand: string | null;
  category: string | null;
  brandId: string | null;
  categories: ProductCategoryLink[];
  tags: ProductTagLink[];
  images: ProductImage[];
  relations: ProductRelation[];
  productType: ProductType;
  options: ProductOption[];
  attributes: Record<string, string>;
  imageUrl: string | null;
  url: string | null;
  active: boolean;
  status: ProductStatus;
  source: string;
  externalId: string | null;
  /** Filter-only per SPEC §4 — never display; the shown range is `priceRange` below. */
  priceMin: string | null;
  priceMax: string | null;
  /** Server-computed effective-now range (Plan A canonical §6, §2/§7) — rendered verbatim; the UI never derives a money range. null when the product has no priced active variants. */
  priceRange: { min: string; max: string } | null;
  currency: string;
  slug: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  minOrderQty: number | null;
  maxOrderQty: number | null;
  qtyStep: number | null;
  soldIndividually: boolean;
  requiresShipping: boolean;
  virtual: boolean;
  externalUrl: string | null;
  externalButtonText: string | null;
  ratingAvg: string | null;
  ratingCount: number | null;
  updatedAt: string;
  variants: AdminVariant[];
}
```

6b. Replace `ProductListParams` + `listProducts` and DELETE `variantPriceRange` (its two call sites are rewritten this task), adding the view helpers:

```ts
export type StockFilter = "in_stock" | "out_of_stock";
export type ProductSort = "name" | "price" | "updated";
export type SortDir = "asc" | "desc";

export interface ProductListParams {
  search?: string;
  page: number;
  pageSize: number;
  status?: ProductStatus;
  /** Matches the node AND its subtree server-side (resolveCategoryFilter, §6). */
  categoryId?: string;
  brandId?: string;
  tagId?: string;
  stock?: StockFilter;
  source?: string;
  sort?: ProductSort;
  dir?: SortDir;
}

/** Pure — unit-tested. Omits unset filters so URLs stay canonical/cacheable. */
export function buildProductListQuery(
  params: ProductListParams,
): URLSearchParams {
  const qs = new URLSearchParams({
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  if (params.search) qs.set("search", params.search);
  if (params.status) qs.set("status", params.status);
  if (params.categoryId) qs.set("categoryId", params.categoryId);
  if (params.brandId) qs.set("brandId", params.brandId);
  if (params.tagId) qs.set("tagId", params.tagId);
  if (params.stock) qs.set("stock", params.stock);
  if (params.source) qs.set("source", params.source);
  if (params.sort) qs.set("sort", params.sort);
  if (params.dir) qs.set("dir", params.dir);
  return qs;
}

export function listProducts(
  params: ProductListParams,
): Promise<ProductListResponse> {
  return apiFetch<ProductListResponse>(
    `/api/admin/products?${buildProductListQuery(params)}`,
  );
}

/**
 * "12.34" → 1234 integer cents via string parsing — comparison helper ONLY
 * (iron rule 5: the UI never computes money; the server owns all arithmetic).
 */
export function moneyCents(value: string): number | null {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const whole = Number.parseInt(match[1]!, 10);
  const frac = match[2] ?? "";
  const cents = frac.length === 0 ? 0 : frac.length === 1 ? Number.parseInt(frac, 10) * 10 : Number.parseInt(frac, 10);
  return whole * 100 + cents;
}

/**
 * Displayed price range for the list/detail row. Plan A canonical §6 (§2/§7):
 * the effective-now range is SERVER-computed (per-product `priceRange`, derived
 * from effective prices) and rendered verbatim — the UI never selects or derives
 * a money range client-side, and never falls back to the stored price_min/max.
 * `onSale` folds the server per-variant `onSale` flags over ACTIVE variants
 * (a boolean OR — not money math).
 */
export function displayPriceRange(product: AdminProduct): {
  min: string | null;
  max: string | null;
  onSale: boolean;
} {
  const onSale = product.variants.some((v) => v.active && v.onSale);
  return {
    min: product.priceRange?.min ?? null,
    max: product.priceRange?.max ?? null,
    onSale,
  };
}

/** Aggregate stock across active variants (plain integer math — not money). */
export function stockSummary(product: AdminProduct): {
  label: string;
  tone: "ok" | "out" | "muted";
} {
  let tracked = false;
  let total = 0;
  let anyIn = false;
  for (const variant of product.variants) {
    if (!variant.active) continue;
    if (variant.stockQty != null) {
      tracked = true;
      total += variant.stockQty;
    }
    if (variant.stockStatus === "in_stock") anyIn = true;
  }
  if (tracked) {
    return total > 0
      ? { label: `${total} in stock`, tone: "ok" }
      : { label: "Out of stock", tone: "out" };
  }
  if (anyIn) return { label: "In stock", tone: "ok" };
  const anyOut = product.variants.some(
    (v) => v.active && v.stockStatus === "out_of_stock",
  );
  return anyOut
    ? { label: "Out of stock", tone: "out" }
    : { label: "Not tracked", tone: "muted" };
}

export const SOURCE_LABELS: Record<string, string> = {
  manual: "Manual",
  woocommerce: "WooCommerce",
  shopify: "Shopify",
  cscart: "CS-Cart",
};

export const STATUS_OPTIONS: ReadonlyArray<{
  value: ProductStatus;
  label: string;
}> = [
  { value: "draft", label: "Draft" },
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
];

/** Status change (bulk + archive dialog). PATCH keeps `active` in sync server-side (§1). */
export function setProductStatus(
  id: string,
  status: ProductStatus,
): Promise<AdminProduct> {
  return updateProduct(id, { status } as UpdateProductInput);
}
```

(If `UpdateProductInput` already includes `status` — it must, post Plan A — drop the `as UpdateProductInput` cast; keep it only if typecheck demands a narrower literal type.)

- [ ] **Step 7: Run the pure tests to verify they pass**

Run: same command as Step 3.
Expected: PASS (all catalog-tree + products-view tests).

- [ ] **Step 8: Create `apps/web/src/components/ui/checkbox.tsx`**

```tsx
import * as React from "react";
import { Check, Minus } from "lucide-react";

import { cn } from "@/lib/utils";

export interface CheckboxProps
  extends Omit<React.ComponentProps<"input">, "type"> {
  indeterminate?: boolean;
}

/**
 * Styled native checkbox (same philosophy as ui/select.tsx: the native
 * control's keyboard/AT behavior for free). Flat per DESIGN.md — border +
 * brand fill when checked, no shadows.
 */
export function Checkbox({ className, indeterminate, ...props }: CheckboxProps) {
  const ref = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!indeterminate;
  }, [indeterminate]);
  return (
    <span className={cn("relative inline-flex size-4 shrink-0", className)}>
      <input
        ref={ref}
        type="checkbox"
        className="peer size-4 cursor-pointer appearance-none rounded-[4px] border border-input bg-transparent transition-colors outline-none checked:border-brand checked:bg-brand indeterminate:border-brand indeterminate:bg-brand focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50"
        {...props}
      />
      <Check
        aria-hidden
        className="pointer-events-none absolute inset-0 m-auto hidden size-3 text-brand-foreground peer-checked:block peer-indeterminate:hidden"
      />
      <Minus
        aria-hidden
        className="pointer-events-none absolute inset-0 m-auto hidden size-3 text-brand-foreground peer-indeterminate:block"
      />
    </span>
  );
}
```

- [ ] **Step 9: Create `apps/web/src/components/products/catalog-nav.tsx`**

The catalog's secondary nav. Per DESIGN.md the admin rail stays calm (one "Products" entry, already prefix-active for all `/products/*`); the sub-surfaces are in-page pill tabs:

```tsx
"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { Route } from "next";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/products" as Route, label: "Products" },
  { href: "/products/categories" as Route, label: "Categories" },
  { href: "/products/brands" as Route, label: "Brands" },
  { href: "/products/promotions" as Route, label: "Promotions" },
];

/** Secondary nav for the catalog surfaces (SPEC v1.3 §7). */
export function CatalogNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Catalog sections" className="flex flex-wrap gap-1">
      {TABS.map(({ href, label }) => {
        // /products is a prefix of the others — exact match for it,
        // prefix match for the rest (editor pages keep "Products" active).
        const active =
          href === "/products"
            ? pathname === "/products" ||
              (pathname.startsWith("/products/") &&
                !TABS.slice(1).some((t) => pathname.startsWith(t.href)))
            : pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "rounded-full border px-3 py-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-transparent bg-brand-soft text-brand"
                : "border-border text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
```

(`--brand-soft` is exposed as the `bg-brand-soft` utility by the Tailwind 4 token setup in `globals.css` — verify with `grep -n "brand-soft" apps/web/src/app/globals.css`; if the utility name differs, use the same class the `Badge` `brand` variant uses.)

- [ ] **Step 10: Create `apps/web/src/components/products/products-toolbar.tsx`**

```tsx
"use client";

import * as React from "react";
import { Search, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { Brand, ProductTag } from "@/lib/catalog";
import type { FlatCategory } from "@/lib/catalog-tree";
import {
  SOURCE_LABELS,
  STATUS_OPTIONS,
  type ProductStatus,
  type StockFilter,
} from "@/lib/products";

export interface ProductFilters {
  status: ProductStatus | "";
  categoryId: string;
  brandId: string;
  tagId: string;
  stock: StockFilter | "";
  source: string;
}

export const EMPTY_FILTERS: ProductFilters = {
  status: "",
  categoryId: "",
  brandId: "",
  tagId: "",
  stock: "",
  source: "",
};

interface ProductsToolbarProps {
  searchInput: string;
  onSearchInput: (value: string) => void;
  filters: ProductFilters;
  onFilters: (filters: ProductFilters) => void;
  categories: FlatCategory[];
  brands: Brand[];
  tags: ProductTag[];
}

/**
 * Search + the six §7 filters. Category options are the flattened tree with
 * depth indentation — selecting a parent filters the WHOLE subtree
 * (server-side resolveCategoryFilter).
 */
export function ProductsToolbar({
  searchInput,
  onSearchInput,
  filters,
  onFilters,
  categories,
  brands,
  tags,
}: ProductsToolbarProps) {
  const active = Object.values(filters).some((v) => v !== "");
  function set<K extends keyof ProductFilters>(key: K, value: ProductFilters[K]) {
    onFilters({ ...filters, [key]: value });
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative w-full max-w-xs">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={searchInput}
          onChange={(e) => onSearchInput(e.target.value)}
          placeholder="Search products…"
          aria-label="Search products"
          className="pl-8"
        />
      </div>
      <Select
        aria-label="Filter by status"
        className="w-32"
        value={filters.status}
        onChange={(e) => set("status", e.target.value as ProductFilters["status"])}
      >
        <option value="">All statuses</option>
        {STATUS_OPTIONS.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by category (includes subcategories)"
        className="w-44"
        value={filters.categoryId}
        onChange={(e) => set("categoryId", e.target.value)}
      >
        <option value="">All categories</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {"\u00A0\u00A0".repeat(c.depth)}
            {c.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by brand"
        className="w-36"
        value={filters.brandId}
        onChange={(e) => set("brandId", e.target.value)}
      >
        <option value="">All brands</option>
        {brands.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by tag"
        className="w-36"
        value={filters.tagId}
        onChange={(e) => set("tagId", e.target.value)}
      >
        <option value="">All tags</option>
        {tags.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by stock"
        className="w-36"
        value={filters.stock}
        onChange={(e) => set("stock", e.target.value as ProductFilters["stock"])}
      >
        <option value="">Any stock</option>
        <option value="in_stock">In stock</option>
        <option value="out_of_stock">Out of stock</option>
      </Select>
      <Select
        aria-label="Filter by source"
        className="w-36"
        value={filters.source}
        onChange={(e) => set("source", e.target.value)}
      >
        <option value="">All sources</option>
        {Object.entries(SOURCE_LABELS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      {active && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onFilters(EMPTY_FILTERS)}
        >
          <X aria-hidden />
          Clear filters
        </Button>
      )}
    </div>
  );
}
```

- [ ] **Step 11: Create `apps/web/src/components/products/bulk-bar.tsx`**

```tsx
"use client";

import { Archive, CircleCheck, X } from "lucide-react";

import { Button } from "@/components/ui/button";

interface BulkBarProps {
  count: number;
  busy: boolean;
  onActivate: () => void;
  onArchive: () => void;
  onClear: () => void;
}

/** Selection action bar — appears between toolbar and table when rows are selected. */
export function BulkBar({ count, busy, onActivate, onArchive, onClear }: BulkBarProps) {
  if (count === 0) return null;
  return (
    <div
      role="toolbar"
      aria-label="Bulk actions"
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-brand-soft px-3 py-2"
    >
      <p className="text-sm font-medium">
        <span className="tabular-nums">{count}</span> selected
      </p>
      <div className="ml-auto flex items-center gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={onActivate}>
          <CircleCheck aria-hidden />
          Set active
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={onArchive}>
          <Archive aria-hidden />
          Archive
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClear} aria-label="Clear selection">
          <X aria-hidden />
        </Button>
      </div>
    </div>
  );
}
```

- [ ] **Step 12: Create `apps/web/src/components/products/archive-dialog.tsx`**

The v1.3 replacement for `deactivate-dialog.tsx` (spec §7: "Deactivate dialog becomes status change (archive)"):

```tsx
"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { setProductStatus, type AdminProduct } from "@/lib/products";

interface ArchiveDialogProps {
  product: AdminProduct | null;
  onOpenChange: (open: boolean) => void;
}

export function ArchiveDialog({ product, onOpenChange }: ArchiveDialogProps) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (id: string) => setProductStatus(id, "archived"),
    onSuccess: async () => {
      toast.success("Product archived");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not archive");
    },
  });
  return (
    <Dialog open={product !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Archive product?</DialogTitle>
          <DialogDescription>
            “{product?.name}” disappears from your agent's answers, search, and
            the widget immediately. Order history is kept, and you can restore
            it any time by setting the status back to Active.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={mutation.isPending}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={mutation.isPending}
            onClick={() => {
              if (product) mutation.mutate(product.id);
            }}
          >
            {mutation.isPending ? "Archiving…" : "Archive"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 13: Rewrite `apps/web/src/components/products/products-table.tsx`**

Full replacement (columns per §7: select, thumbnail, name+SKU count, status badge, category chips, brand, effective price range, stock summary, source badge, updated, actions; sortable name/price/updated):

```tsx
"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  CircleCheck,
  ImageOff,
  MoreHorizontal,
  Pencil,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPriceRange, formatRelativeTime } from "@/lib/format";
import {
  displayPriceRange,
  stockSummary,
  SOURCE_LABELS,
  type AdminProduct,
  type ProductSort,
  type SortDir,
} from "@/lib/products";
import { cn } from "@/lib/utils";

interface ProductsTableProps {
  data: AdminProduct[];
  isLoading: boolean;
  isFetching: boolean;
  filtersActive: boolean;
  sort: ProductSort;
  dir: SortDir;
  onSortChange: (sort: ProductSort) => void;
  selected: ReadonlySet<string>;
  onToggleRow: (id: string) => void;
  onToggleAll: () => void;
  onArchive: (product: AdminProduct) => void;
  onActivate: (product: AdminProduct) => void;
}

function SortableHeader({
  label,
  column,
  sort,
  dir,
  onSortChange,
}: {
  label: string;
  column: ProductSort;
  sort: ProductSort;
  dir: SortDir;
  onSortChange: (sort: ProductSort) => void;
}) {
  const active = sort === column;
  return (
    <button
      type="button"
      onClick={() => onSortChange(column)}
      aria-label={`Sort by ${label}`}
      aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : undefined}
      className="inline-flex cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {label}
      {active ? (
        dir === "asc" ? (
          <ArrowUp className="size-3.5" aria-hidden />
        ) : (
          <ArrowDown className="size-3.5" aria-hidden />
        )
      ) : (
        <ChevronsUpDown className="size-3.5 text-muted-foreground" aria-hidden />
      )}
    </button>
  );
}

function StatusBadge({ status }: { status: AdminProduct["status"] }) {
  if (status === "active") return <Badge variant="success">Active</Badge>;
  if (status === "draft") return <Badge variant="warning">Draft</Badge>;
  return <Badge variant="secondary">Archived</Badge>;
}

export function ProductsTable({
  data,
  isLoading,
  isFetching,
  filtersActive,
  sort,
  dir,
  onSortChange,
  selected,
  onToggleRow,
  onToggleAll,
  onArchive,
  onActivate,
}: ProductsTableProps) {
  const router = useRouter();
  const allSelected = data.length > 0 && data.every((p) => selected.has(p.id));
  const someSelected = data.some((p) => selected.has(p.id));

  const columns = React.useMemo<ColumnDef<AdminProduct>[]>(
    () => [
      {
        id: "select",
        header: () => (
          <Checkbox
            aria-label="Select all on this page"
            checked={allSelected}
            indeterminate={!allSelected && someSelected}
            onChange={onToggleAll}
          />
        ),
        cell: ({ row }) => (
          <Checkbox
            aria-label={`Select ${row.original.name}`}
            checked={selected.has(row.original.id)}
            onChange={() => onToggleRow(row.original.id)}
            onClick={(e) => e.stopPropagation()}
          />
        ),
      },
      {
        id: "name",
        header: () => (
          <SortableHeader label="Product" column="name" sort={sort} dir={dir} onSortChange={onSortChange} />
        ),
        cell: ({ row }) => {
          const product = row.original;
          const activeVariants = product.variants.filter((v) => v.active).length;
          return (
            <div
              className={cn(
                "flex min-w-56 items-center gap-3",
                product.status === "archived" && "opacity-60",
              )}
            >
              {product.imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts; next/image needs a domain allowlist
                <img
                  src={product.imageUrl}
                  alt=""
                  className="size-10 shrink-0 rounded-md border border-border object-cover"
                  loading="lazy"
                />
              ) : (
                <span className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground">
                  <ImageOff className="size-4" aria-hidden />
                </span>
              )}
              <div className="min-w-0">
                <p className="truncate font-medium">{product.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {product.brand ? `${product.brand} · ` : ""}
                  <span className="tabular-nums">{activeVariants}</span>{" "}
                  {activeVariants === 1 ? "variant" : "variants"}
                </p>
              </div>
            </div>
          );
        },
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        id: "categories",
        header: "Categories",
        cell: ({ row }) => {
          const links = row.original.categories;
          if (links.length === 0)
            return <span className="text-muted-foreground">—</span>;
          const shown = links.slice(0, 2);
          return (
            <div className="flex max-w-52 flex-wrap gap-1">
              {shown.map((c) => (
                <Badge key={c.id} variant={c.isPrimary ? "brand" : "outline"}>
                  {c.name}
                </Badge>
              ))}
              {links.length > 2 && (
                <Badge variant="outline" className="tabular-nums">
                  +{links.length - 2}
                </Badge>
              )}
            </div>
          );
        },
      },
      {
        id: "price",
        header: () => (
          <SortableHeader label="Price" column="price" sort={sort} dir={dir} onSortChange={onSortChange} />
        ),
        cell: ({ row }) => {
          const { min, max, onSale } = displayPriceRange(row.original);
          return (
            <span className="tabular-nums whitespace-nowrap">
              {formatPriceRange(min, max, row.original.currency)}
              {onSale && (
                <Badge variant="brand" className="ml-1.5">
                  Sale
                </Badge>
              )}
            </span>
          );
        },
      },
      {
        id: "stock",
        header: "Stock",
        cell: ({ row }) => {
          const { label, tone } = stockSummary(row.original);
          return (
            <span
              className={cn(
                "tabular-nums whitespace-nowrap",
                tone === "out" && "text-destructive",
                tone === "muted" && "text-muted-foreground",
              )}
            >
              {label}
            </span>
          );
        },
      },
      {
        id: "source",
        header: "Source",
        cell: ({ row }) => (
          <Badge variant="outline">
            {SOURCE_LABELS[row.original.source] ?? row.original.source}
          </Badge>
        ),
      },
      {
        id: "updated",
        header: () => (
          <SortableHeader label="Updated" column="updated" sort={sort} dir={dir} onSortChange={onSortChange} />
        ),
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground">
            {formatRelativeTime(row.original.updatedAt)}
          </span>
        ),
      },
      {
        id: "actions",
        header: "",
        cell: ({ row }) => {
          const product = row.original;
          return (
            <div className="text-right" onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={`Actions for ${product.name}`}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MoreHorizontal className="size-4" aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() =>
                      router.push(`/products/${product.id}` as Route)
                    }
                  >
                    <Pencil aria-hidden />
                    Edit
                  </DropdownMenuItem>
                  {product.status === "archived" ? (
                    <DropdownMenuItem onSelect={() => onActivate(product)}>
                      <CircleCheck aria-hidden />
                      Restore (set active)
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      onSelect={() => onArchive(product)}
                      className="text-destructive hover:text-destructive [&_svg]:text-destructive"
                    >
                      <Archive aria-hidden />
                      Archive
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    [
      allSelected,
      someSelected,
      selected,
      sort,
      dir,
      onSortChange,
      onToggleRow,
      onToggleAll,
      onArchive,
      onActivate,
      router,
    ],
  );

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualFiltering: true,
    manualSorting: true,
  });

  return (
    <div
      className={cn(
        "overflow-x-auto rounded-xl border border-border bg-card transition-opacity",
        isFetching && !isLoading && "opacity-70",
      )}
    >
      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id} className="hover:bg-transparent">
              {headerGroup.headers.map((header) => (
                <TableHead key={header.id}>
                  {header.isPlaceholder
                    ? null
                    : flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {isLoading ? (
            Array.from({ length: 5 }, (_, i) => (
              <TableRow key={`skeleton-${i}`}>
                {columns.map((column, j) => (
                  <TableCell key={column.id ?? j}>
                    <Skeleton className="h-5 w-full max-w-40" />
                  </TableCell>
                ))}
              </TableRow>
            ))
          ) : table.getRowModel().rows.length === 0 ? (
            <TableRow>
              <TableCell
                colSpan={columns.length}
                className="py-10 text-center text-muted-foreground"
              >
                {filtersActive
                  ? "No products match these filters."
                  : "No products on this page."}
              </TableCell>
            </TableRow>
          ) : (
            table.getRowModel().rows.map((row) => (
              <TableRow
                key={row.id}
                className="cursor-pointer"
                onClick={() =>
                  router.push(`/products/${row.original.id}` as Route)
                }
              >
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
```

(Row click navigates to the editor — `/products/[id]` lands in Task 2; until then the route 404s at runtime, which is fine mid-plan since nothing deploys between tasks. If the repo's eslint setup rejects the `eslint-disable-next-line @next/next/no-img-element` comment form, drop the comment — `pnpm --filter @chaty/web typecheck` is the gate, not lint.)

- [ ] **Step 14: Rewrite `apps/web/src/components/products/products-client.tsx`**

```tsx
"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { FileUp, PackageOpen, Plus } from "lucide-react";
import { toast } from "sonner";

import { ArchiveDialog } from "@/components/products/archive-dialog";
import { BulkBar } from "@/components/products/bulk-bar";
import { CatalogNav } from "@/components/products/catalog-nav";
import { CsvImportDialog } from "@/components/products/csv-import-dialog";
import {
  EMPTY_FILTERS,
  ProductsToolbar,
  type ProductFilters,
} from "@/components/products/products-toolbar";
import { ProductsTable } from "@/components/products/products-table";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { listBrands, listCategories, listProductTags } from "@/lib/catalog";
import { flattenTree } from "@/lib/catalog-tree";
import {
  listProducts,
  setProductStatus,
  type AdminProduct,
  type ProductSort,
  type ProductStatus,
  type SortDir,
} from "@/lib/products";
import { useDebouncedValue } from "@/lib/use-debounced-value";

const PAGE_SIZES = [10, 20, 50] as const;

export function ProductsClient() {
  const router = useRouter();
  const queryClient = useQueryClient();

  const [searchInput, setSearchInput] = React.useState("");
  const [filters, setFilters] = React.useState<ProductFilters>(EMPTY_FILTERS);
  const [sort, setSort] = React.useState<ProductSort>("updated");
  const [dir, setDir] = React.useState<SortDir>("desc");
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState<number>(20);
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(new Set());
  const search = useDebouncedValue(searchInput.trim(), 300);

  // Any query change resets pagination and selection.
  React.useEffect(() => {
    setPage(1);
    setSelected(new Set());
  }, [search, filters, sort, dir, pageSize]);

  const listParams = {
    ...(search === "" ? {} : { search }),
    ...(filters.status === "" ? {} : { status: filters.status }),
    ...(filters.categoryId === "" ? {} : { categoryId: filters.categoryId }),
    ...(filters.brandId === "" ? {} : { brandId: filters.brandId }),
    ...(filters.tagId === "" ? {} : { tagId: filters.tagId }),
    ...(filters.stock === "" ? {} : { stock: filters.stock }),
    ...(filters.source === "" ? {} : { source: filters.source }),
    sort,
    dir,
    page,
    pageSize,
  };

  const query = useQuery({
    queryKey: ["products", listParams],
    queryFn: () => listProducts(listParams),
    placeholderData: keepPreviousData,
  });

  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: listCategories,
    staleTime: 60_000,
  });
  const brandsQuery = useQuery({
    queryKey: ["brands"],
    queryFn: listBrands,
    staleTime: 60_000,
  });
  const tagsQuery = useQuery({
    queryKey: ["product-tags"],
    queryFn: listProductTags,
    staleTime: 60_000,
  });
  const flatCategories = React.useMemo(
    () => flattenTree(categoriesQuery.data?.tree ?? []),
    [categoriesQuery.data],
  );

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: ProductStatus }) =>
      setProductStatus(id, status),
    onSuccess: async (_data, vars) => {
      toast.success(vars.status === "active" ? "Product activated" : "Product archived");
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not update status");
    },
  });

  const [bulkBusy, setBulkBusy] = React.useState(false);
  async function bulkSetStatus(status: ProductStatus) {
    const ids = [...selected];
    setBulkBusy(true);
    const results = await Promise.allSettled(
      ids.map((id) => setProductStatus(id, status)),
    );
    setBulkBusy(false);
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed === 0) {
      toast.success(
        `${ids.length} ${ids.length === 1 ? "product" : "products"} ${status === "active" ? "activated" : "archived"}`,
      );
    } else {
      toast.error(`${failed} of ${ids.length} failed — the rest were updated`);
    }
    setSelected(new Set());
    await queryClient.invalidateQueries({ queryKey: ["products"] });
  }

  const [archiving, setArchiving] = React.useState<AdminProduct | null>(null);
  const [importOpen, setImportOpen] = React.useState(false);

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);
  const filtersActive =
    search !== "" || Object.values(filters).some((v) => v !== "");
  const isEmptyCatalog =
    query.isSuccess && total === 0 && !filtersActive && page === 1;

  function handleSortChange(column: ProductSort) {
    if (column === sort) {
      setDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSort(column);
      setDir(column === "updated" ? "desc" : "asc");
    }
  }

  function toggleRow(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleAll() {
    setSelected((prev) =>
      items.every((p) => prev.has(p.id))
        ? new Set()
        : new Set(items.map((p) => p.id)),
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Products</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The catalog your agent quotes prices and stock from.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => setImportOpen(true)}>
            <FileUp aria-hidden />
            Import CSV
          </Button>
          <Button
            variant="brand"
            onClick={() => router.push("/products/new" as Route)}
          >
            <Plus aria-hidden />
            Add product
          </Button>
        </div>
      </div>

      <CatalogNav />

      {isEmptyCatalog ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <PackageOpen className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No products yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Add your first product or import your whole catalog from a CSV
                — your agent can only sell what it can see.
              </p>
            </div>
            <div className="mt-2 flex gap-2">
              <Button
                variant="brand"
                onClick={() => router.push("/products/new" as Route)}
              >
                <Plus aria-hidden />
                Add product
              </Button>
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                <FileUp aria-hidden />
                Import CSV
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
          <ProductsToolbar
            searchInput={searchInput}
            onSearchInput={setSearchInput}
            filters={filters}
            onFilters={setFilters}
            categories={flatCategories}
            brands={brandsQuery.data?.items ?? []}
            tags={tagsQuery.data?.items ?? []}
          />

          <BulkBar
            count={selected.size}
            busy={bulkBusy}
            onActivate={() => void bulkSetStatus("active")}
            onArchive={() => void bulkSetStatus("archived")}
            onClear={() => setSelected(new Set())}
          />

          {query.isError ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
                <p className="text-sm text-destructive">
                  {query.error instanceof Error
                    ? query.error.message
                    : "Failed to load products"}
                </p>
                <Button variant="outline" onClick={() => void query.refetch()}>
                  Try again
                </Button>
              </CardContent>
            </Card>
          ) : (
            <>
              <ProductsTable
                data={items}
                isLoading={query.isPending}
                isFetching={query.isFetching}
                filtersActive={filtersActive}
                sort={sort}
                dir={dir}
                onSortChange={handleSortChange}
                selected={selected}
                onToggleRow={toggleRow}
                onToggleAll={toggleAll}
                onArchive={setArchiving}
                onActivate={(product) =>
                  statusMutation.mutate({ id: product.id, status: "active" })
                }
              />

              <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
                <p aria-live="polite">
                  {total === 0
                    ? "No results"
                    : `Showing ${rangeStart}–${rangeEnd} of ${total}`}
                </p>
                <div className="flex items-center gap-2">
                  <Select
                    aria-label="Rows per page"
                    value={String(pageSize)}
                    onChange={(e) => setPageSize(Number(e.target.value))}
                    className="w-28"
                  >
                    {PAGE_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size} / page
                      </option>
                    ))}
                  </Select>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1 || query.isFetching}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </Button>
                  <span className="tabular-nums">
                    {page} / {pageCount}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= pageCount || query.isFetching}
                    onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      <ArchiveDialog
        product={archiving}
        onOpenChange={(open) => {
          if (!open) setArchiving(null);
        }}
      />
      <CsvImportDialog open={importOpen} onOpenChange={setImportOpen} />
    </div>
  );
}
```

Note: after this rewrite `DeactivateDialog` is no longer imported anywhere; `ProductFormDialog` is STILL imported by onboarding's `apps/web/src/components/onboarding/step-products.tsx` (this task does not touch onboarding). Both dialog files stay on disk (still typechecked) until Task 10, which first rewires `step-products.tsx` to `/products/new` (Task 10 Step 4b) and then deletes them. `variantPriceRange` was deleted from `lib/products.ts` in Step 6 — confirm nothing else imports it: `grep -rn "variantPriceRange" apps/web/src` must return nothing.

- [ ] **Step 15: Typecheck + web suite**

Run:
```bash
pnpm --filter @chaty/web typecheck
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test
```
Expected: typecheck clean (this is also the wire-shape gate: if Plan A's `UpdateProductInput` does not have `status`, or `AdminProduct` fields drifted, it fails HERE — fix `lib/products.ts`, not components); web suite ≥ baseline + 12 new tests (catalog-tree 5, products-view 7 — count whatever the two new files actually report and record it).

- [ ] **Step 16: Commit**

```bash
git add apps/web/src/lib/catalog.ts apps/web/src/lib/catalog-tree.ts apps/web/src/lib/catalog-tree.test.ts apps/web/src/lib/products.ts apps/web/src/lib/products-view.test.ts apps/web/src/components/ui/checkbox.tsx apps/web/src/components/products
git commit -m "feat(web): v1.3 products list — filters, sort, bulk activate/archive, taxonomy client layer

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 2: Full-page editor skeleton — form model, Essentials + Organization cards

**Files:**
- Modify: `apps/web/src/lib/format.ts` (APPEND `localInputFromIso`/`isoFromLocalInput`; the file already exists — keep every existing export, `formatPriceRange`/`formatPrice`/`formatRelativeTime`/`CURRENCIES`/`Currency` are load-bearing across orders/billing/conversations/products)
- Create: `apps/web/src/lib/format.test.ts`
- Create: `apps/web/src/components/products/editor/variants-model.ts` (pure option/matrix helpers, lifted from the old dialog)
- Create: `apps/web/src/components/products/editor/variants-model.test.ts`
- Create: `apps/web/src/components/products/editor/form-model.ts` (THE editor schema + payload builders)
- Create: `apps/web/src/components/products/editor/form-model.test.ts`
- Create: `apps/web/src/components/products/editor/product-editor.tsx`
- Create: `apps/web/src/components/products/editor/card-essentials.tsx`
- Create: `apps/web/src/components/products/editor/card-organization.tsx`
- Create: `apps/web/src/components/products/editor/category-multiselect.tsx`
- Create: `apps/web/src/components/products/editor/brand-combobox.tsx`
- Create: `apps/web/src/components/products/editor/tags-combobox.tsx`
- Create: `apps/web/src/app/(dashboard)/products/new/page.tsx`
- Create: `apps/web/src/app/(dashboard)/products/[id]/page.tsx`
- Modify: `apps/web/src/lib/products.ts` (add `getProductById`)

**Interfaces:**
- Consumes: Task 1's `lib/products.ts`/`lib/catalog.ts`/`lib/catalog-tree.ts`; `CreateProductInput`/`UpdateProductInput` (type-only, from `@chaty/core/products` — post-Plan-A these include every §6 field); `FormField` (`@/components/form-field`); existing GET `/api/admin/products/[id]` (verified on disk).
- Produces (Tasks 3-6 register fields on THIS form and mount cards into THIS frame):
  - `form-model.ts`: `productEditorSchema`, `ProductEditorValues` (complete — every card's fields exist from this task on), `EditorImageRow { url: string; alt: string; variantKey: string | null }`, `EditorTierRow { minQty: string; unitPrice: string }`, `EditorVariantRow`, `EditorAttributeRow { key: string; value: string }`, `newProductValues()`, `valuesFromProduct(p: AdminProduct)`, `buildCreatePayload(v): CreateProductInput`, `buildPatchPayload(v, opts: PatchBuildOptions): UpdateProductInput`, `PatchBuildOptions { applyShippingToAllVariants: boolean; applyBackorderToAllVariants: boolean }`, `PRICE_RE`, `INT_RE`. **Plan A canonical §6 PATCH shape:** `buildPatchPayload` emits `categoryIds[]` (index 0 = primary category), `tagIds[]`, ordered `images[]` (array order = position, server rewrites), and per-variant `tiers[]` — NOT `categories:[{id,isPrimary}]`/`tags`.
  - `product-editor.tsx`: `<ProductEditor productId={string | null} />` — `null` = create mode; exposes an internal `EditorCardProps { form: UseFormReturn<ProductEditorValues>; product: AdminProduct | null }` type imported by every card.
  - `lib/products.ts`: `getProductById(id: string): Promise<AdminProduct>`.
  - `lib/format.ts`: `localInputFromIso(iso: string | null): string`, `isoFromLocalInput(local: string): string | null`.
  - `variants-model.ts`: `splitValues`, `parseOptions`, `comboKey(optionValues): string`, `buildCombos(options): Record<string, string>[]`, `syncVariantRows(current: EditorVariantRow[], combos): EditorVariantRow[]`, `MAX_VARIANTS = 100`, `MAX_OPTIONS = 3`.

- [ ] **Step 1: Reconcile against shipped code**

Read `packages/core/src/products/service.ts` — the extended `createProductInputSchema` / `updateProductInputSchema` (exact key names for `categoryIds`, `brandId`, `tagIds`, `images`, `relations`, per-variant `tiers`, and the new scalar columns). Plan A canonical §6 shapes: `categoryIds: string[]` (**index 0 = primary category** — NOT `categories:[{id,isPrimary}]`), `tagIds: string[]` (tag ids — NOT `tags`), `images: Array<{ url: string; alt?: string | null; position: number; variantId?: string | null }>` (ordered; server rewrites positions), `variants[n].tiers: Array<{ minQty: number; unitPrice: string }>`. Because `buildCreatePayload`/`buildPatchPayload` return the CORE types, `pnpm --filter @chaty/web typecheck` fails on any mismatch — align `form-model.ts` mappers, nothing else.

- [ ] **Step 2: Write the failing tests**

Create `apps/web/src/lib/format.test.ts`:

```ts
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
```

Create `apps/web/src/components/products/editor/variants-model.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  buildCombos,
  comboKey,
  MAX_VARIANTS,
  parseOptions,
  splitValues,
  syncVariantRows,
} from "./variants-model";
import type { EditorVariantRow } from "./form-model";

describe("splitValues / parseOptions", () => {
  it("splits comma lists, trims, dedupes case-insensitively", () => {
    expect(splitValues(" S, m , s,M,L ")).toEqual(["S", "m", "L"]);
  });
  it("drops nameless/valueless options", () => {
    expect(
      parseOptions([
        { name: "Size", values: "S,M" },
        { name: "", values: "x" },
        { name: "Color", values: "  " },
      ]),
    ).toEqual([{ name: "Size", values: ["S", "M"] }]);
  });
});

describe("comboKey / buildCombos", () => {
  it("is order- and case-insensitive", () => {
    expect(comboKey({ Size: "M", Color: "Red" })).toBe(
      comboKey({ color: "red", size: "m" }),
    );
  });
  it("builds the cartesian product, capped at MAX_VARIANTS", () => {
    const combos = buildCombos([
      { name: "Size", values: ["S", "M"] },
      { name: "Color", values: ["Red", "Blue"] },
    ]);
    expect(combos).toHaveLength(4);
    const big = buildCombos([
      { name: "A", values: Array.from({ length: 20 }, (_, i) => `a${i}`) },
      { name: "B", values: Array.from({ length: 20 }, (_, i) => `b${i}`) },
    ]);
    expect(big).toHaveLength(MAX_VARIANTS);
  });
});

describe("syncVariantRows", () => {
  const kept: EditorVariantRow = {
    id: "v-existing",
    comboKey: comboKey({ Size: "S" }),
    optionValues: { Size: "S" },
    price: "10.00",
    salePrice: "8.00",
    saleStartsAt: "",
    saleEndsAt: "",
    sku: "SKU-S",
    barcode: "",
    stockQty: "3",
    imageUrl: "",
    tiers: [{ minQty: "5", unitPrice: "9.00" }],
  };
  it("preserves typed data + ids for surviving combos, blanks new ones, drops removed ones", () => {
    const next = syncVariantRows(
      [kept],
      buildCombos([{ name: "Size", values: ["S", "M"] }]),
    );
    expect(next).toHaveLength(2);
    expect(next[0]).toMatchObject({ id: "v-existing", price: "10.00", sku: "SKU-S" });
    expect(next[0]!.tiers).toEqual(kept.tiers);
    expect(next[1]).toMatchObject({ price: "", sku: "", optionValues: { Size: "M" } });
    const gone = syncVariantRows([kept], buildCombos([{ name: "Size", values: ["M"] }]));
    expect(gone).toHaveLength(1);
    expect(gone[0]!.id).toBeUndefined();
  });
});
```

Create `apps/web/src/components/products/editor/form-model.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { AdminProduct } from "@/lib/products";
import {
  buildCreatePayload,
  buildPatchPayload,
  newProductValues,
  productEditorSchema,
  valuesFromProduct,
} from "./form-model";

const BASE_PRODUCT: AdminProduct = {
  id: "p1",
  name: "Boots",
  description: "Leather",
  brand: "Acme",
  brandId: "brand-1",
  category: "Shoes",
  categories: [
    { id: "cat-1", name: "Shoes", isPrimary: true },
    { id: "cat-2", name: "Sale", isPrimary: false },
  ],
  tags: [{ id: "tag-1", name: "winter" }],
  images: [
    { id: "img-1", url: "https://x/1.jpg", alt: "front", position: 0, variantId: null },
    { id: "img-2", url: "https://x/2.jpg", alt: null, position: 1, variantId: null },
    { id: "img-3", url: "https://x/v.jpg", alt: null, position: 0, variantId: "v1" },
  ],
  relations: [],
  productType: "simple",
  options: [],
  attributes: { material: "leather" },
  imageUrl: "https://x/1.jpg",
  url: null,
  active: true,
  status: "active",
  source: "manual",
  externalId: null,
  priceMin: null,
  priceMax: null,
  currency: "GEL",
  slug: "boots",
  metaTitle: null,
  metaDescription: null,
  minOrderQty: 1,
  maxOrderQty: null,
  qtyStep: null,
  soldIndividually: false,
  requiresShipping: true,
  virtual: false,
  externalUrl: null,
  externalButtonText: null,
  ratingAvg: null,
  ratingCount: null,
  updatedAt: "2026-07-14T00:00:00.000Z",
  variants: [
    {
      id: "v1",
      productId: "p1",
      sku: "B-1",
      optionValues: {},
      price: "50.00",
      compareAtPrice: "70.00",
      salePrice: "40.00",
      saleStartsAt: "2026-07-01T00:00:00.000Z",
      saleEndsAt: null,
      barcode: "123",
      weightG: 900,
      lengthMm: 300,
      widthMm: 120,
      heightMm: 110,
      backorderPolicy: null,
      tiers: [{ minQty: 3, unitPrice: "45.00" }],
      effectivePrice: "40.00",
      onSale: true,
      currency: "GEL",
      stockStatus: "in_stock",
      stockQty: 7,
      imageUrl: "https://x/v.jpg",
      externalId: null,
      active: true,
      updatedAt: "2026-07-14T00:00:00.000Z",
    },
  ],
};

describe("valuesFromProduct → buildPatchPayload round-trip (simple product)", () => {
  const values = valuesFromProduct(BASE_PRODUCT);

  it("hydrates organization, gallery (variant rows excluded), pricing and inventory", () => {
    expect(values.status).toBe("active");
    expect(values.brandId).toBe("brand-1");
    expect(values.categoryIds).toEqual(["cat-1", "cat-2"]);
    expect(values.primaryCategoryId).toBe("cat-1");
    expect(values.tagIds).toEqual(["tag-1"]);
    expect(values.images).toEqual([
      { url: "https://x/1.jpg", alt: "front", variantKey: null },
      { url: "https://x/2.jpg", alt: "", variantKey: null },
    ]);
    expect(values.price).toBe("50.00");
    expect(values.salePrice).toBe("40.00");
    expect(values.tiers).toEqual([{ minQty: "3", unitPrice: "45.00" }]);
    expect(values.backorder).toBe(""); // NULL = inherit tenant default
    expect(values.weightG).toBe("900");
    expect(values.attributes).toEqual([{ key: "material", value: "leather" }]);
  });

  it("builds a PATCH payload the core schema accepts, with gallery + variant image rows merged", () => {
    const patch = buildPatchPayload(values, {
      applyShippingToAllVariants: true,
      applyBackorderToAllVariants: true,
    });
    expect(patch.status).toBe("active");
    expect(patch.brandId).toBe("brand-1");
    // categoryIds[0] is the primary (cat-1); the rest follow in their existing order.
    expect(patch.categoryIds).toEqual(["cat-1", "cat-2"]);
    expect(patch.tagIds).toEqual(["tag-1"]);
    // Gallery rows (variantId null, positions 0..n) + the simple variant's image row.
    expect(patch.images).toEqual([
      { url: "https://x/1.jpg", alt: "front", position: 0, variantId: null },
      { url: "https://x/2.jpg", alt: null, position: 1, variantId: null },
    ]);
    const variant = patch.variants![0]!;
    expect(variant).toMatchObject({
      id: "v1",
      price: "50.00",
      salePrice: "40.00",
      barcode: "123",
      weightG: 900,
      backorderPolicy: null,
      tiers: [{ minQty: 3, unitPrice: "45.00" }],
      stockQty: 7,
    });
    expect(patch.minOrderQty).toBe(1);
    expect(patch.soldIndividually).toBe(false);
  });

  it("validates: schema rejects a bad price and a zero tier minQty", () => {
    const bad = { ...values, price: "abc" };
    expect(productEditorSchema.safeParse(bad).success).toBe(false);
    const badTier = { ...values, tiers: [{ minQty: "0", unitPrice: "1.00" }] };
    expect(productEditorSchema.safeParse(badTier).success).toBe(false);
    expect(productEditorSchema.safeParse(values).success).toBe(true);
  });
});

describe("create payload (basics only — POST contract is the pre-v1.3 shape)", () => {
  it("carries name/type/description/variants and nothing v1.3-only", () => {
    const values = { ...newProductValues(), name: "New", price: "9.99" };
    const create = buildCreatePayload(values);
    expect(create.name).toBe("New");
    expect(create.variants).toEqual([
      { price: "9.99", sku: null, stockQty: null },
    ]);
    expect("categoryIds" in create).toBe(false);
  });
});
```

- [ ] **Step 3: Run to verify failure**

Run:
```bash
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test -- format variants-model form-model
```
Expected: FAIL — modules don't exist.

- [ ] **Step 4: Add the datetime helpers to `apps/web/src/lib/format.ts`**

Append:

```ts
/**
 * <input type="datetime-local"> ⇄ ISO-8601 UTC. The input speaks local
 * wall-clock ("2026-07-20T14:30"); the API speaks UTC ISO. Conversion is
 * timezone-correct via Date (times only — money never passes through here).
 */
export function localInputFromIso(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function isoFromLocalInput(local: string): string | null {
  if (local.trim() === "") return null;
  const date = new Date(local);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}
```

- [ ] **Step 5: Create `apps/web/src/components/products/editor/variants-model.ts`**

Lift the pure helpers out of `product-form-dialog.tsx` (which Task 10 deletes), extended for the v1.3 row shape:

```ts
/**
 * Pure option/matrix logic for the Variants card. Lifted from the retired
 * product-form-dialog; the row shape now carries sale/barcode/tiers/image.
 */
import type { ProductOption } from "@/lib/products";
import type { EditorVariantRow } from "./form-model";

export const MAX_VARIANTS = 100;
export const MAX_OPTIONS = 3;

export function splitValues(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(",")) {
    const value = piece.trim();
    if (value && !seen.has(value.toLowerCase())) {
      seen.add(value.toLowerCase());
      out.push(value);
    }
  }
  return out;
}

export function parseOptions(
  options: Array<{ name: string; values: string }>,
): ProductOption[] {
  return options
    .map((option) => ({ name: option.name.trim(), values: splitValues(option.values) }))
    .filter((option) => option.name !== "" && option.values.length > 0);
}

/** Case-insensitive combo signature — the service normalizes to lowercase. */
export function comboKey(optionValues: Record<string, string>): string {
  return Object.entries(optionValues)
    .map(([name, value]) => [name.trim().toLowerCase(), value.trim().toLowerCase()])
    .sort(([a], [b]) => (a as string).localeCompare(b as string))
    .map(([name, value]) => `${name}=${value}`)
    .join("|");
}

/** Cartesian product of option values, capped at MAX_VARIANTS combinations. */
export function buildCombos(options: ProductOption[]): Record<string, string>[] {
  if (options.length === 0) return [];
  let combos: Record<string, string>[] = [{}];
  for (const option of options) {
    const next: Record<string, string>[] = [];
    for (const combo of combos) {
      for (const value of option.values) {
        if (next.length >= MAX_VARIANTS) break;
        next.push({ ...combo, [option.name]: value });
      }
    }
    combos = next;
  }
  return combos.slice(0, MAX_VARIANTS);
}

export function blankVariantRow(
  combo: Record<string, string>,
): EditorVariantRow {
  return {
    comboKey: comboKey(combo),
    optionValues: combo,
    price: "",
    salePrice: "",
    saleStartsAt: "",
    saleEndsAt: "",
    sku: "",
    barcode: "",
    stockQty: "",
    imageUrl: "",
    tiers: [],
  };
}

/** Regenerate the matrix, preserving typed data + row ids for surviving combos. */
export function syncVariantRows(
  current: EditorVariantRow[],
  combos: Record<string, string>[],
): EditorVariantRow[] {
  const existing = new Map(current.map((row) => [row.comboKey, row]));
  return combos.map((combo) => {
    const key = comboKey(combo);
    const kept = existing.get(key);
    return kept
      ? { ...kept, optionValues: combo, comboKey: key }
      : blankVariantRow(combo);
  });
}
```

- [ ] **Step 6: Create `apps/web/src/components/products/editor/form-model.ts`**

The COMPLETE editor schema — every card in Tasks 3-6 registers fields defined here; nothing is added to it later:

```ts
/**
 * The one form model behind /products/new and /products/[id] (SPEC v1.3 §7).
 * Field-level UX validation lives here; the shared @chaty/core input schemas
 * run again on the built payload server-side. Currency is deliberately
 * absent — the service stamps the workspace/store currency (§1/§3), and tier
 * currency is stamped from the variant (§1) so tier rows are {minQty,
 * unitPrice} only.
 *
 * Save contract (§6): POST /api/admin/products takes the pre-v1.3 basics;
 * PATCH takes everything. Create mode therefore POSTs the basics, then
 * immediately PATCHes the v1.3 surface (create-then-patch composite —
 * see ProductEditor.save).
 */
import { z } from "zod";

import { isoFromLocalInput, localInputFromIso } from "@/lib/format";
import type {
  CreateProductInput,
  UpdateProductInput,
} from "@chaty/core/products";
import type { AdminProduct } from "@/lib/products";
import { comboKey } from "./variants-model";

export const PRICE_RE = /^\d{1,10}(\.\d{1,2})?$/;
export const INT_RE = /^\d*$/;

const priceField = z.string().trim();
const intField = z.string().trim().regex(INT_RE, { error: "Whole number" });
const optionalPrice = priceField.refine(
  (v) => v === "" || PRICE_RE.test(v),
  { error: "Enter a price like 49.90" },
);

const tierRowSchema = z.object({
  minQty: z
    .string()
    .trim()
    .regex(/^\d+$/, { error: "Whole number" })
    .refine((v) => Number.parseInt(v, 10) >= 1, { error: "Min qty is at least 1" }),
  unitPrice: z.string().trim().regex(PRICE_RE, { error: "Enter a price like 49.90" }),
});
export type EditorTierRow = z.infer<typeof tierRowSchema>;

const imageRowSchema = z.object({
  url: z.url({ error: "Enter a full URL" }),
  alt: z.string().max(300, { error: "Keep alt text under 300 characters" }),
  /** null = gallery image; a variant comboKey (or variant id) = that variant's image. */
  variantKey: z.string().nullable(),
});
export type EditorImageRow = z.infer<typeof imageRowSchema>;

const attributeRowSchema = z.object({
  key: z.string().trim().min(1, { error: "Name required" }).max(120, { error: "Too long" }),
  value: z.string().trim().min(1, { error: "Value required" }).max(1000, { error: "Too long" }),
});
export type EditorAttributeRow = z.infer<typeof attributeRowSchema>;

const variantRowSchema = z.object({
  id: z.string().optional(),
  comboKey: z.string(),
  optionValues: z.record(z.string(), z.string()),
  price: z.string(),
  salePrice: z.string(),
  saleStartsAt: z.string(), // datetime-local value ("" = unset)
  saleEndsAt: z.string(),
  sku: z.string().max(120, { error: "Keep SKUs under 120 characters" }),
  barcode: z.string().max(120, { error: "Too long" }),
  stockQty: intField,
  imageUrl: z.string(), // one of the gallery URLs or ""
  tiers: z.array(tierRowSchema).max(20, { error: "Up to 20 tiers" }),
});
export type EditorVariantRow = z.infer<typeof variantRowSchema>;

export const productEditorSchema = z
  .object({
    productType: z.enum(["simple", "variable", "external"]),
    /** Hidden: the simple/external product's variant row id ("" when new) — PATCH must target it, not replace it. */
    defaultVariantId: z.string(),
    name: z
      .string()
      .trim()
      .min(1, { error: "Name is required" })
      .max(500, { error: "Keep names under 500 characters" }),
    description: z.string().max(10_000, { error: "Too long (10000 max)" }),
    status: z.enum(["draft", "active", "archived"]),
    brandId: z.string(), // "" = none
    categoryIds: z.array(z.string()),
    primaryCategoryId: z.string(), // "" = none; must be ∈ categoryIds when set
    tagIds: z.array(z.string()),
    images: z.array(imageRowSchema).max(24, { error: "Up to 24 images" }),
    url: z.union([z.literal(""), z.url({ error: "Enter a full URL" })]),
    // Pricing (simple products; variable products price in the matrix)
    price: z.string(),
    compareAtPrice: optionalPrice,
    salePrice: optionalPrice,
    saleStartsAt: z.string(),
    saleEndsAt: z.string(),
    tiers: z.array(tierRowSchema).max(20, { error: "Up to 20 tiers" }),
    // Inventory
    sku: z.string().max(120, { error: "Keep SKUs under 120 characters" }),
    barcode: z.string().max(120, { error: "Too long" }),
    stockQty: intField,
    backorder: z.enum(["", "allow", "deny"]), // "" = inherit tenant default (NULL)
    soldIndividually: z.boolean(),
    minOrderQty: intField,
    maxOrderQty: intField,
    qtyStep: intField,
    // Shipping
    weightG: intField,
    lengthMm: intField,
    widthMm: intField,
    heightMm: intField,
    requiresShipping: z.boolean(),
    virtual: z.boolean(),
    // Variants (variable products)
    options: z
      .array(
        z.object({
          name: z.string().trim().min(1, { error: "Option name required" }).max(80, { error: "Too long" }),
          values: z.string().trim().min(1, { error: "Add at least one value" }),
        }),
      )
      .max(3, { error: "Up to 3 options" }),
    variants: z.array(variantRowSchema),
    // SEO
    slug: z
      .string()
      .trim()
      .max(200, { error: "Too long" })
      .refine((v) => v === "" || /^[a-z0-9]+(-[a-z0-9]+)*$/.test(v), {
        error: "Lowercase letters, digits and hyphens only",
      }),
    metaTitle: z.string().max(300, { error: "Too long" }),
    metaDescription: z.string().max(1000, { error: "Too long" }),
    // Attributes
    attributes: z.array(attributeRowSchema).max(40, { error: "Up to 40 attributes" }),
  })
  .superRefine((value, ctx) => {
    if (value.productType !== "variable") {
      if (!PRICE_RE.test(value.price)) {
        ctx.addIssue({ code: "custom", path: ["price"], message: "Enter a price like 49.90" });
      }
    } else {
      if (value.options.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["options"],
          message: "Variable products need at least one option (e.g. Size)",
        });
      }
      if (value.variants.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["variants"],
          message: "Add option values to generate variants",
        });
      }
      value.variants.forEach((variant, index) => {
        if (!PRICE_RE.test(variant.price)) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "price"],
            message: "Enter a price like 49.90",
          });
        }
        if (variant.salePrice !== "" && !PRICE_RE.test(variant.salePrice)) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "salePrice"],
            message: "Enter a price like 49.90",
          });
        }
      });
    }
    if (value.primaryCategoryId !== "" && !value.categoryIds.includes(value.primaryCategoryId)) {
      ctx.addIssue({
        code: "custom",
        path: ["primaryCategoryId"],
        message: "The primary category must be one of the selected categories",
      });
    }
    const minQ = value.minOrderQty === "" ? null : Number.parseInt(value.minOrderQty, 10);
    const maxQ = value.maxOrderQty === "" ? null : Number.parseInt(value.maxOrderQty, 10);
    if (minQ !== null && minQ < 1) {
      ctx.addIssue({ code: "custom", path: ["minOrderQty"], message: "At least 1" });
    }
    if (minQ !== null && maxQ !== null && maxQ < minQ) {
      ctx.addIssue({
        code: "custom",
        path: ["maxOrderQty"],
        message: "Max must be ≥ min",
      });
    }
    if (value.qtyStep !== "" && Number.parseInt(value.qtyStep, 10) < 1) {
      ctx.addIssue({ code: "custom", path: ["qtyStep"], message: "At least 1" });
    }
    if (
      value.saleStartsAt !== "" &&
      value.saleEndsAt !== "" &&
      value.saleEndsAt < value.saleStartsAt
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["saleEndsAt"],
        message: "Sale ends before it starts",
      });
    }
  });

export type ProductEditorValues = z.infer<typeof productEditorSchema>;

export function newProductValues(): ProductEditorValues {
  return {
    productType: "simple",
    defaultVariantId: "",
    name: "",
    description: "",
    status: "active",
    brandId: "",
    categoryIds: [],
    primaryCategoryId: "",
    tagIds: [],
    images: [],
    url: "",
    price: "",
    compareAtPrice: "",
    salePrice: "",
    saleStartsAt: "",
    saleEndsAt: "",
    tiers: [],
    sku: "",
    barcode: "",
    stockQty: "",
    backorder: "",
    soldIndividually: false,
    minOrderQty: "",
    maxOrderQty: "",
    qtyStep: "",
    weightG: "",
    lengthMm: "",
    widthMm: "",
    heightMm: "",
    requiresShipping: true,
    virtual: false,
    options: [],
    variants: [],
    slug: "",
    metaTitle: "",
    metaDescription: "",
    attributes: [],
  };
}

const str = (v: string | null | undefined): string => v ?? "";
const numStr = (v: number | null | undefined): string => (v == null ? "" : String(v));

export function valuesFromProduct(product: AdminProduct): ProductEditorValues {
  const base = newProductValues();
  const gallery = product.images
    .filter((img) => img.variantId === null)
    .sort((a, b) => a.position - b.position)
    .map((img) => ({ url: img.url, alt: str(img.alt), variantKey: null }));
  const variantImageByVariantId = new Map(
    product.images
      .filter((img) => img.variantId !== null)
      .map((img) => [img.variantId!, img.url]),
  );
  const defaultVariant = product.variants[0];

  const common: ProductEditorValues = {
    ...base,
    productType: product.productType,
    defaultVariantId:
      product.productType !== "variable" ? (defaultVariant?.id ?? "") : "",
    name: product.name,
    description: str(product.description),
    status: product.status,
    brandId: str(product.brandId),
    categoryIds: product.categories.map((c) => c.id),
    primaryCategoryId: product.categories.find((c) => c.isPrimary)?.id ?? "",
    tagIds: product.tags.map((t) => t.id),
    images: gallery,
    url: str(product.url),
    soldIndividually: product.soldIndividually,
    minOrderQty: numStr(product.minOrderQty),
    maxOrderQty: numStr(product.maxOrderQty),
    qtyStep: numStr(product.qtyStep),
    requiresShipping: product.requiresShipping,
    virtual: product.virtual,
    slug: str(product.slug),
    metaTitle: str(product.metaTitle),
    metaDescription: str(product.metaDescription),
    attributes: Object.entries(product.attributes).map(([key, value]) => ({ key, value })),
    // Card-level variant fields hydrate from the first variant (simple: THE
    // variant; variable: representative — the payload only applies them to
    // all variants when the merchant edits them, see PatchBuildOptions).
    backorder: defaultVariant?.backorderPolicy ?? "",
    weightG: numStr(defaultVariant?.weightG),
    lengthMm: numStr(defaultVariant?.lengthMm),
    widthMm: numStr(defaultVariant?.widthMm),
    heightMm: numStr(defaultVariant?.heightMm),
  };

  if (product.productType !== "variable") {
    return {
      ...common,
      price: str(defaultVariant?.price),
      compareAtPrice: str(defaultVariant?.compareAtPrice),
      salePrice: str(defaultVariant?.salePrice),
      saleStartsAt: localInputFromIso(defaultVariant?.saleStartsAt ?? null),
      saleEndsAt: localInputFromIso(defaultVariant?.saleEndsAt ?? null),
      tiers: (defaultVariant?.tiers ?? []).map((t) => ({
        minQty: String(t.minQty),
        unitPrice: t.unitPrice,
      })),
      sku: str(defaultVariant?.sku),
      barcode: str(defaultVariant?.barcode),
      stockQty: numStr(defaultVariant?.stockQty),
    };
  }

  return {
    ...common,
    options: (product.options ?? []).map((option) => ({
      name: option.name,
      values: option.values.join(", "),
    })),
    variants: product.variants
      .filter((variant) => variant.active)
      .map((variant) => ({
        id: variant.id,
        comboKey: comboKey(variant.optionValues),
        optionValues: variant.optionValues,
        price: variant.price,
        salePrice: str(variant.salePrice),
        saleStartsAt: localInputFromIso(variant.saleStartsAt),
        saleEndsAt: localInputFromIso(variant.saleEndsAt),
        sku: str(variant.sku),
        barcode: str(variant.barcode),
        stockQty: numStr(variant.stockQty),
        imageUrl: variantImageByVariantId.get(variant.id) ?? "",
        tiers: variant.tiers.map((t) => ({ minQty: String(t.minQty), unitPrice: t.unitPrice })),
      })),
  };
}

const emptyToNull = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};
const intOrNull = (value: string): number | null =>
  value.trim() === "" ? null : Number.parseInt(value, 10);

export interface PatchBuildOptions {
  /** Variable products: write card-level weight/dims onto EVERY variant (only when the merchant edited them — dirtyFields). */
  applyShippingToAllVariants: boolean;
  /** Same rule for the backorder select. */
  applyBackorderToAllVariants: boolean;
}

function buildVariantPayloads(
  values: ProductEditorValues,
  opts: PatchBuildOptions,
): NonNullable<UpdateProductInput["variants"]> {
  const shipping = {
    weightG: intOrNull(values.weightG),
    lengthMm: intOrNull(values.lengthMm),
    widthMm: intOrNull(values.widthMm),
    heightMm: intOrNull(values.heightMm),
  };
  const backorderPolicy = values.backorder === "" ? null : values.backorder;
  const tiersOf = (tiers: EditorTierRow[]) =>
    tiers.map((t) => ({ minQty: Number.parseInt(t.minQty, 10), unitPrice: t.unitPrice.trim() }));

  if (values.productType !== "variable") {
    return [
      {
        // RECONCILE: field names against the shipped variant input schema.
        ...(values.defaultVariantId ? { id: values.defaultVariantId } : {}),
        price: values.price.trim(),
        compareAtPrice: emptyToNull(values.compareAtPrice),
        salePrice: emptyToNull(values.salePrice),
        saleStartsAt: isoFromLocalInput(values.saleStartsAt),
        saleEndsAt: isoFromLocalInput(values.saleEndsAt),
        sku: emptyToNull(values.sku),
        barcode: emptyToNull(values.barcode),
        stockQty: intOrNull(values.stockQty),
        backorderPolicy,
        ...shipping,
        tiers: tiersOf(values.tiers),
      },
    ];
  }
  return values.variants.map((variant) => ({
    ...(variant.id ? { id: variant.id } : {}),
    optionValues: variant.optionValues,
    price: variant.price.trim(),
    salePrice: emptyToNull(variant.salePrice),
    saleStartsAt: isoFromLocalInput(variant.saleStartsAt),
    saleEndsAt: isoFromLocalInput(variant.saleEndsAt),
    sku: emptyToNull(variant.sku),
    barcode: emptyToNull(variant.barcode),
    stockQty: intOrNull(variant.stockQty),
    ...(opts.applyBackorderToAllVariants ? { backorderPolicy } : {}),
    ...(opts.applyShippingToAllVariants ? shipping : {}),
    tiers: tiersOf(variant.tiers),
  }));
}

/** POST body — the pre-v1.3 basics ONLY (§6 extends PATCH, not POST). */
export function buildCreatePayload(values: ProductEditorValues): CreateProductInput {
  return {
    name: values.name.trim(),
    productType: values.productType === "variable" ? "variable" : "simple",
    description: values.description,
    url: emptyToNull(values.url),
    ...(values.productType === "variable"
      ? {
          options: values.options.map((o) => ({
            name: o.name.trim(),
            values: o.values.split(",").map((v) => v.trim()).filter(Boolean),
          })),
          variants: values.variants.map((v) => ({
            optionValues: v.optionValues,
            price: v.price.trim(),
            sku: emptyToNull(v.sku),
            stockQty: intOrNull(v.stockQty),
          })),
        }
      : {
          variants: [
            {
              price: values.price.trim(),
              sku: emptyToNull(values.sku),
              stockQty: intOrNull(values.stockQty),
            },
          ],
        }),
  };
}

/** PATCH body — the full v1.3 surface. Variant image rows are derived from each row's imageUrl pick. */
export function buildPatchPayload(
  values: ProductEditorValues,
  opts: PatchBuildOptions,
): UpdateProductInput {
  const galleryImages = values.images
    .filter((img) => img.variantKey === null)
    .map((img, index) => ({
      url: img.url,
      alt: emptyToNull(img.alt),
      position: index,
      variantId: null,
    }));
  const variantImages =
    values.productType === "variable"
      ? values.variants
          .filter((v) => v.id && v.imageUrl !== "")
          .map((v) => ({ url: v.imageUrl, alt: null, position: 0, variantId: v.id! }))
      : [];
  return {
    name: values.name.trim(),
    description: values.description,
    status: values.status,
    brandId: emptyToNull(values.brandId),
    // Plan A canonical §6: categoryIds[] with index 0 = primary (NOT categories:[{id,isPrimary}]).
    categoryIds: ((): string[] => {
      const primary = values.primaryCategoryId || values.categoryIds[0] || "";
      return primary === ""
        ? values.categoryIds
        : [primary, ...values.categoryIds.filter((id) => id !== primary)];
    })(),
    tagIds: values.tagIds,
    images: [...galleryImages, ...variantImages],
    url: emptyToNull(values.url),
    slug: emptyToNull(values.slug),
    metaTitle: emptyToNull(values.metaTitle),
    metaDescription: emptyToNull(values.metaDescription),
    minOrderQty: intOrNull(values.minOrderQty),
    maxOrderQty: intOrNull(values.maxOrderQty),
    qtyStep: intOrNull(values.qtyStep),
    soldIndividually: values.soldIndividually,
    requiresShipping: values.requiresShipping,
    virtual: values.virtual,
    attributes: Object.fromEntries(
      values.attributes.map((row) => [row.key.trim(), row.value.trim()]),
    ),
    ...(values.productType === "variable"
      ? {
          options: values.options.map((o) => ({
            name: o.name.trim(),
            values: o.values.split(",").map((v) => v.trim()).filter(Boolean),
          })),
        }
      : {}),
    variants: buildVariantPayloads(values, opts),
  };
}
```

Note on the round-trip test's `images` expectation: a NEW variant row (no id yet) cannot carry an image row — its variant id doesn't exist until the service creates it. The editor therefore only offers the image picker on saved variants (`v.id` set), and `buildPatchPayload` filters on `v.id` — this is why the simple-product test expects gallery rows only.

- [ ] **Step 7: Add `getProductById` to `apps/web/src/lib/products.ts`**

```ts
/** Single product for the editor (route exists on disk — 404 → ApiError). */
export function getProductById(id: string): Promise<AdminProduct> {
  return apiFetch<AdminProduct>(
    `/api/admin/products/${encodeURIComponent(id)}`,
  );
}
```

- [ ] **Step 8: Run the pure tests to verify they pass**

Run: same command as Step 3. Expected: PASS. If `buildPatchPayload`'s return type errors against the shipped `UpdateProductInput`, the core schema uses different key names — fix the mapper keys per Step 1 findings, adjust the test expectations to the SAME names, re-run.

- [ ] **Step 9: Create `apps/web/src/components/products/editor/product-editor.tsx`**

```tsx
"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useForm, type UseFormReturn } from "react-hook-form";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createProduct,
  getProductById,
  updateProduct,
  type AdminProduct,
} from "@/lib/products";
import { CardEssentials } from "./card-essentials";
import { CardOrganization } from "./card-organization";
import {
  buildCreatePayload,
  buildPatchPayload,
  newProductValues,
  productEditorSchema,
  valuesFromProduct,
  type ProductEditorValues,
} from "./form-model";

/** Every editor card receives exactly this. */
export interface EditorCardProps {
  form: UseFormReturn<ProductEditorValues>;
  /** null in create mode (Media stages URLs; Related/Translations show a save-first note). */
  product: AdminProduct | null;
}

function EditorSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[2fr_1fr]">
      <div className="flex flex-col gap-5">
        <Skeleton className="h-56 w-full" />
        <Skeleton className="h-72 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
      <div className="flex flex-col gap-5">
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    </div>
  );
}

export function ProductEditor({ productId }: { productId: string | null }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const isEdit = productId !== null;

  const productQuery = useQuery({
    queryKey: ["product", productId],
    queryFn: () => getProductById(productId!),
    enabled: isEdit,
  });
  const product = productQuery.data ?? null;

  const form = useForm<ProductEditorValues>({
    resolver: zodResolver(productEditorSchema),
    defaultValues: newProductValues(),
  });
  const { formState, reset, handleSubmit } = form;

  // Hydrate once the product arrives (and after each save's refetch).
  React.useEffect(() => {
    if (product) reset(valuesFromProduct(product));
  }, [product, reset]);

  const saveMutation = useMutation({
    mutationFn: async (values: ProductEditorValues) => {
      const opts = {
        applyShippingToAllVariants:
          values.productType !== "variable" ||
          !!(
            formState.dirtyFields.weightG ||
            formState.dirtyFields.lengthMm ||
            formState.dirtyFields.widthMm ||
            formState.dirtyFields.heightMm
          ),
        applyBackorderToAllVariants:
          values.productType !== "variable" || !!formState.dirtyFields.backorder,
      };
      if (isEdit) {
        return updateProduct(productId, buildPatchPayload(values, opts));
      }
      // Create-then-patch composite (§6 extends PATCH, not POST): POST the
      // basics, then PATCH the v1.3 surface onto the new id.
      const created = await createProduct(buildCreatePayload(values));
      try {
        return await updateProduct(created.id, buildPatchPayload(values, opts));
      } catch (error) {
        // The product EXISTS — land the merchant on it instead of losing work.
        toast.error(
          error instanceof Error
            ? `Saved the basics, but some details failed: ${error.message}`
            : "Saved the basics, but some details failed — review and save again.",
        );
        return created;
      }
    },
    onSuccess: async (saved) => {
      toast.success(isEdit ? "Product saved" : "Product created");
      await queryClient.invalidateQueries({ queryKey: ["products"] });
      queryClient.setQueryData(["product", saved.id], saved);
      if (!isEdit) {
        router.replace(`/products/${saved.id}` as Route);
      } else {
        reset(valuesFromProduct(saved));
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not save the product",
      );
    },
  });

  if (isEdit && productQuery.isPending) {
    return (
      <div className="flex flex-col gap-5">
        <Skeleton className="h-9 w-64" />
        <EditorSkeleton />
      </div>
    );
  }
  if (isEdit && productQuery.isError) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
          <p className="text-sm text-destructive">
            {productQuery.error instanceof Error
              ? productQuery.error.message
              : "Product not found"}
          </p>
          <Button variant="outline" onClick={() => router.push("/products" as Route)}>
            Back to products
          </Button>
        </CardContent>
      </Card>
    );
  }

  const status = form.watch("status");

  return (
    <form
      onSubmit={handleSubmit(
        (values) => saveMutation.mutate(values),
        () => toast.error("Fix the highlighted fields first"),
      )}
      noValidate
      className="flex flex-col gap-5"
    >
      {/* Sticky action header — the save button is the view's ONE filled accent. */}
      <div className="sticky top-14 z-30 -mx-4 flex flex-wrap items-center gap-3 border-b border-border bg-background/85 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <Link
          href={"/products" as Route}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-4" aria-hidden />
          Products
        </Link>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-tight">
          {isEdit ? product?.name || "Edit product" : "New product"}
        </h1>
        {status === "active" ? (
          <Badge variant="success">Active</Badge>
        ) : status === "draft" ? (
          <Badge variant="warning">Draft</Badge>
        ) : (
          <Badge variant="secondary">Archived</Badge>
        )}
        <Button
          type="submit"
          variant="brand"
          disabled={saveMutation.isPending || (isEdit && !formState.isDirty)}
        >
          {saveMutation.isPending
            ? "Saving…"
            : isEdit
              ? "Save changes"
              : "Create product"}
        </Button>
      </div>

      {/* Task 10 mounts <SyncedBanner source={product.source} /> here. */}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <CardEssentials form={form} product={product} />
          {/* Task 3 mounts <CardMedia /> here */}
          {/* Task 4 mounts <CardPricing /> + <CardInventory /> + <CardShipping /> here */}
          {/* Task 5 mounts <CardVariants /> here (variable products) */}
          {/* Task 6 mounts <CardRelated /> + <CardTranslations /> here */}
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <CardOrganization form={form} product={product} />
          {/* Task 6 mounts <CardSeo /> + <CardAttributes /> here */}
        </div>
      </div>
    </form>
  );
}
```

- [ ] **Step 10: Create `apps/web/src/components/products/editor/card-essentials.tsx`**

```tsx
"use client";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { EditorCardProps } from "./product-editor";

export function CardEssentials({ form, product }: EditorCardProps) {
  const {
    register,
    setValue,
    watch,
    formState: { errors },
  } = form;
  const productType = watch("productType");
  const isEdit = product !== null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Essentials</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Product type</span>
          {isEdit ? (
            <Badge variant="outline" className="capitalize">
              {productType}
            </Badge>
          ) : (
            <div role="radiogroup" aria-label="Product type" className="grid grid-cols-2 gap-2">
              {(
                [
                  ["simple", "Simple", "One price, one stock level"],
                  ["variable", "Variable", "Sizes, colors — per-variant prices"],
                ] as const
              ).map(([value, label, hint]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={productType === value}
                  onClick={() => setValue("productType", value, { shouldDirty: true })}
                  className={cn(
                    "cursor-pointer rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    productType === value
                      ? "border-ring bg-accent"
                      : "border-border hover:bg-accent/50",
                  )}
                >
                  <p className="text-sm font-medium">{label}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
                </button>
              ))}
            </div>
          )}
          {productType === "external" && (
            <p className="text-xs text-muted-foreground">
              External (affiliate) product — synced from your store; not
              orderable through chaty.
            </p>
          )}
        </div>

        <FormField label="Name" htmlFor="p-name" error={errors.name?.message}>
          <Input
            id="p-name"
            placeholder="Leather ankle boots"
            aria-invalid={!!errors.name}
            {...register("name")}
          />
        </FormField>

        <FormField
          label="Description"
          htmlFor="p-description"
          error={errors.description?.message}
        >
          <Textarea
            id="p-description"
            rows={5}
            placeholder="What should your agent know about this product?"
            aria-invalid={!!errors.description}
            {...register("description")}
          />
        </FormField>

        <FormField
          label="Product URL"
          htmlFor="p-url"
          error={errors.url?.message}
          hint="The product page in your own store, if any."
        >
          <Input id="p-url" type="url" placeholder="https://…" aria-invalid={!!errors.url} {...register("url")} />
        </FormField>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 11: Create the three Organization pickers**

`apps/web/src/components/products/editor/category-multiselect.tsx` — TagPicker-idiom checkbox menu over the flattened tree, with inline create (goes to the currently highlighted parent when "under" is chosen):

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Plus } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select } from "@/components/ui/select";
import { createCategory, listCategories } from "@/lib/catalog";
import { flattenTree, MAX_CATEGORY_DEPTH } from "@/lib/catalog-tree";
import { cn } from "@/lib/utils";

interface CategoryMultiselectProps {
  selectedIds: string[];
  primaryId: string;
  onChange: (ids: string[], primaryId: string) => void;
}

/**
 * §7 Organization: category tree multiselect with inline create. Any number
 * of links; exactly one primary (radio dot) when any are selected — the
 * primary drives the denormalized products.category (§1).
 */
export function CategoryMultiselect({
  selectedIds,
  primaryId,
  onChange,
}: CategoryMultiselectProps) {
  const queryClient = useQueryClient();
  const treeQuery = useQuery({ queryKey: ["categories"], queryFn: listCategories, staleTime: 60_000 });
  const flat = React.useMemo(
    () => flattenTree(treeQuery.data?.tree ?? []),
    [treeQuery.data],
  );
  const byId = React.useMemo(() => new Map(flat.map((c) => [c.id, c])), [flat]);

  const [newName, setNewName] = React.useState("");
  const [newParent, setNewParent] = React.useState("");

  const createMutation = useMutation({
    mutationFn: () =>
      createCategory({ name: newName.trim(), parentId: newParent === "" ? null : newParent }),
    onSuccess: async (created) => {
      toast.success(`Category “${created.name}” created`);
      setNewName("");
      await queryClient.invalidateQueries({ queryKey: ["categories"] });
      toggle(created.id, true);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not create category");
    },
  });

  function toggle(id: string, forceOn = false) {
    const on = forceOn || !selectedIds.includes(id);
    const next = on ? [...new Set([...selectedIds, id])] : selectedIds.filter((x) => x !== id);
    let nextPrimary = primaryId;
    if (on && next.length === 1) nextPrimary = id;
    if (!on && primaryId === id) nextPrimary = next[0] ?? "";
    if (!next.includes(nextPrimary)) nextPrimary = next[0] ?? "";
    onChange(next, nextPrimary);
  }

  return (
    <div className="flex flex-col gap-2">
      <DropdownMenu className="w-full">
        <DropdownMenuTrigger className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40">
          <span className={cn("truncate", selectedIds.length === 0 && "text-muted-foreground")}>
            {selectedIds.length === 0
              ? "Choose categories…"
              : `${selectedIds.length} selected`}
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-80 p-0">
          <div className="max-h-64 overflow-y-auto p-1">
            {treeQuery.isPending ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">Loading…</p>
            ) : flat.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                No categories yet — create the first one below.
              </p>
            ) : (
              flat.map((c) => {
                const checked = selectedIds.includes(c.id);
                return (
                  <div key={c.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      onClick={() => toggle(c.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
                      style={{ paddingLeft: `${8 + c.depth * 16}px` }}
                    >
                      <span className="min-w-0 flex-1 truncate">{c.name}</span>
                      {checked && <Check className="size-3.5 shrink-0 text-brand" aria-hidden />}
                    </button>
                    {checked && (
                      <button
                        type="button"
                        aria-label={`Make ${c.name} the primary category`}
                        aria-pressed={primaryId === c.id}
                        onClick={() => onChange(selectedIds, c.id)}
                        className={cn(
                          "mr-1 shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          primaryId === c.id
                            ? "border-transparent bg-brand text-brand-foreground"
                            : "border-border text-muted-foreground hover:text-foreground",
                        )}
                      >
                        primary
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
          <DropdownMenuSeparator />
          <div className="flex flex-col gap-2 p-2">
            <div className="text-xs font-medium text-muted-foreground">New category</div>
            <input
              type="text"
              value={newName}
              maxLength={120}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Category name…"
              className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            <Select
              aria-label="Parent category"
              value={newParent}
              onChange={(e) => setNewParent(e.target.value)}
            >
              <option value="">Top level</option>
              {flat
                .filter((c) => c.depth < MAX_CATEGORY_DEPTH - 1)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {"\u00A0\u00A0".repeat(c.depth)}
                    {c.name}
                  </option>
                ))}
            </Select>
            <button
              type="button"
              disabled={newName.trim() === "" || createMutation.isPending}
              onClick={() => createMutation.mutate()}
              className="inline-flex h-8 items-center justify-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden />
              Create &amp; select
            </button>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selectedIds.map((id) => (
            <Badge key={id} variant={id === primaryId ? "brand" : "outline"}>
              {byId.get(id)?.name ?? "…"}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}
```

`apps/web/src/components/products/editor/brand-combobox.tsx`:

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Plus, X } from "lucide-react";
import { toast } from "sonner";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createBrand, listBrands } from "@/lib/catalog";
import { cn } from "@/lib/utils";

interface BrandComboboxProps {
  value: string; // brand id or ""
  onChange: (brandId: string) => void;
}

/** §7 Organization: single-select brand combobox with search + inline create. */
export function BrandCombobox({ value, onChange }: BrandComboboxProps) {
  const queryClient = useQueryClient();
  const brandsQuery = useQuery({ queryKey: ["brands"], queryFn: listBrands, staleTime: 60_000 });
  const brands = brandsQuery.data?.items ?? [];
  const selected = brands.find((b) => b.id === value) ?? null;
  const [filter, setFilter] = React.useState("");
  const shown = brands.filter((b) =>
    b.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const exactExists = brands.some(
    (b) => b.name.toLowerCase() === filter.trim().toLowerCase(),
  );

  const createMutation = useMutation({
    mutationFn: () => createBrand({ name: filter.trim() }),
    onSuccess: async (created) => {
      toast.success(`Brand “${created.name}” created`);
      setFilter("");
      await queryClient.invalidateQueries({ queryKey: ["brands"] });
      onChange(created.id);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not create brand");
    },
  });

  return (
    <DropdownMenu className="w-full">
      <DropdownMenuTrigger className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40">
        <span className={cn("truncate", !selected && "text-muted-foreground")}>
          {selected ? selected.name : "No brand"}
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72 p-0">
        <div className="p-2">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search or type a new brand…"
            aria-label="Search brands"
            className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          />
        </div>
        <div className="max-h-56 overflow-y-auto p-1">
          {value !== "" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => onChange("")}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
            >
              <X className="size-3.5" aria-hidden />
              Clear brand
            </button>
          )}
          {shown.map((b) => (
            <button
              key={b.id}
              type="button"
              role="menuitemradio"
              aria-checked={b.id === value}
              onClick={() => onChange(b.id)}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
            >
              <span className="min-w-0 flex-1 truncate">{b.name}</span>
              {b.id === value && <Check className="size-3.5 shrink-0 text-brand" aria-hidden />}
            </button>
          ))}
          {shown.length === 0 && filter.trim() === "" && (
            <p className="px-2 py-2 text-xs text-muted-foreground">No brands yet.</p>
          )}
        </div>
        {filter.trim() !== "" && !exactExists && (
          <>
            <DropdownMenuSeparator />
            <div className="p-1">
              <button
                type="button"
                disabled={createMutation.isPending}
                onClick={() => createMutation.mutate()}
                className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden />
                Create “{filter.trim()}”
              </button>
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
```

`apps/web/src/components/products/editor/tags-combobox.tsx`:

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Plus, Tag as TagIcon } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createProductTag, listProductTags } from "@/lib/catalog";

interface TagsComboboxProps {
  selectedIds: string[];
  onChange: (ids: string[]) => void;
}

/** §7 Organization: product-tag multiselect with inline create (product_tag_defs — separate from CRM tags). */
export function TagsCombobox({ selectedIds, onChange }: TagsComboboxProps) {
  const queryClient = useQueryClient();
  const tagsQuery = useQuery({
    queryKey: ["product-tags"],
    queryFn: listProductTags,
    staleTime: 60_000,
  });
  const tags = tagsQuery.data?.items ?? [];
  const [name, setName] = React.useState("");
  const exactExists = tags.some(
    (t) => t.name.toLowerCase() === name.trim().toLowerCase(),
  );

  const createMutation = useMutation({
    mutationFn: () => createProductTag(name.trim()),
    onSuccess: async (created) => {
      setName("");
      await queryClient.invalidateQueries({ queryKey: ["product-tags"] });
      onChange([...new Set([...selectedIds, created.id])]);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not create tag");
    },
  });

  function toggle(id: string) {
    onChange(
      selectedIds.includes(id)
        ? selectedIds.filter((x) => x !== id)
        : [...selectedIds, id],
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger className="inline-flex items-center gap-1 self-start rounded-full border border-dashed border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors outline-none hover:border-solid hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <TagIcon className="size-3" aria-hidden />
          {selectedIds.length === 0 ? "Add tags" : `${selectedIds.length} tags`}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64 p-0">
          <div className="max-h-56 overflow-y-auto p-1">
            {tags.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                No tags yet — create one below.
              </p>
            ) : (
              tags.map((tag) => {
                const assigned = selectedIds.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={assigned}
                    onClick={() => toggle(tag.id)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
                  >
                    <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                    {assigned && <Check className="size-3.5 shrink-0 text-brand" aria-hidden />}
                  </button>
                );
              })
            )}
          </div>
          <DropdownMenuSeparator />
          <div className="flex gap-1.5 p-2">
            <input
              type="text"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              placeholder="New tag…"
              aria-label="New tag name"
              className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            <button
              type="button"
              disabled={name.trim() === "" || exactExists || createMutation.isPending}
              onClick={() => createMutation.mutate()}
              aria-label="Create tag"
              className="inline-flex h-8 items-center justify-center rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden />
            </button>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selectedIds.map((id) => {
            const tag = tags.find((t) => t.id === id);
            return (
              <Badge key={id} variant="outline">
                {tag?.name ?? "…"}
              </Badge>
            );
          })}
        </div>
      )}
    </div>
  );
}
```

- [ ] **Step 12: Create `apps/web/src/components/products/editor/card-organization.tsx`**

```tsx
"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { STATUS_OPTIONS } from "@/lib/products";
import { BrandCombobox } from "./brand-combobox";
import { CategoryMultiselect } from "./category-multiselect";
import type { EditorCardProps } from "./product-editor";
import { TagsCombobox } from "./tags-combobox";

export function CardOrganization({ form }: EditorCardProps) {
  const {
    register,
    control,
    formState: { errors },
  } = form;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Organization</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="p-status">Status</Label>
          <Select id="p-status" {...register("status")}>
            {STATUS_OPTIONS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </Select>
          <p className="text-xs text-muted-foreground">
            Draft and Archived products are invisible to your agent, search,
            and the widget.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Categories</Label>
          <Controller
            control={control}
            name="categoryIds"
            render={({ field }) => (
              <Controller
                control={control}
                name="primaryCategoryId"
                render={({ field: primaryField }) => (
                  <CategoryMultiselect
                    selectedIds={field.value}
                    primaryId={primaryField.value}
                    onChange={(ids, primary) => {
                      field.onChange(ids);
                      primaryField.onChange(primary);
                    }}
                  />
                )}
              />
            )}
          />
          {errors.primaryCategoryId && (
            <p role="alert" className="text-xs text-destructive">
              {errors.primaryCategoryId.message}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Brand</Label>
          <Controller
            control={control}
            name="brandId"
            render={({ field }) => (
              <BrandCombobox value={field.value} onChange={field.onChange} />
            )}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Tags</Label>
          <Controller
            control={control}
            name="tagIds"
            render={({ field }) => (
              <TagsCombobox selectedIds={field.value} onChange={field.onChange} />
            )}
          />
        </div>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 13: Create the two pages**

`apps/web/src/app/(dashboard)/products/new/page.tsx`:

```tsx
import type { Metadata } from "next";

import { ProductEditor } from "@/components/products/editor/product-editor";

export const metadata: Metadata = { title: "New product" };

export default function NewProductPage() {
  return <ProductEditor productId={null} />;
}
```

`apps/web/src/app/(dashboard)/products/[id]/page.tsx`:

```tsx
import type { Metadata } from "next";

import { ProductEditor } from "@/components/products/editor/product-editor";

export const metadata: Metadata = { title: "Edit product" };

export default async function EditProductPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <ProductEditor productId={id} />;
}
```

- [ ] **Step 14: Typecheck + web suite**

Run:
```bash
pnpm --filter @chaty/web typecheck
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test
```
Expected: typecheck clean (the payload builders now compile against the real `CreateProductInput`/`UpdateProductInput`); suite ≥ Task 1 count + format(2) + variants-model(5) + form-model(5) tests.

- [ ] **Step 15: Commit**

```bash
git add apps/web/src/lib/format.ts apps/web/src/lib/format.test.ts apps/web/src/lib/products.ts apps/web/src/components/products/editor "apps/web/src/app/(dashboard)/products/new" "apps/web/src/app/(dashboard)/products/[id]"
git commit -m "feat(web): full-page product editor skeleton — form model, Essentials + Organization cards

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 3: Media card — gallery, URL add, drag reorder, alt text, gated upload

**Files:**
- Modify: `apps/web/src/lib/catalog.ts` (add `probeUploadsGate`, `uploadProductImage`)
- Modify: `apps/web/src/lib/api.ts` (skip the JSON `Content-Type` for `FormData` bodies so the multipart upload flows through `apiFetch` and carries the `X-Chaty-Workspace` assert header)
- Create: `apps/web/src/components/products/editor/media-model.ts` (pure reorder helpers)
- Create: `apps/web/src/components/products/editor/media-model.test.ts`
- Create: `apps/web/src/components/products/editor/card-media.tsx`
- Modify: `apps/web/src/components/products/editor/product-editor.tsx` (mount the card)

**Interfaces:**
- Consumes: `EditorCardProps` (Task 2), form field `images: EditorImageRow[]`; Plan A's `POST /api/admin/products/images` (multipart `file` → `{ url }`, 503 `uploads_not_configured` when the S3 gate is off) and `GET /api/admin/uploads/config` → `{ productImages: boolean }` (Plan A canonical §6 — side-effect-free gate probe, no rate-limit consumption); existing `apiFetch`/`setAssertedWorkspace` (`@/lib/api`).
- Produces: `probeUploadsGate(): Promise<boolean>`, `uploadProductImage(file: File): Promise<{ url: string }>`, `moveItem<T>(list: T[], from: number, to: number): T[]`, `<CardMedia />` mounted in the editor.

- [ ] **Step 1: Reconcile**

Read Plan A's `apps/web/src/app/api/admin/products/images/route.ts` (confirm multipart field `file`, success `{ url }`, 503 `uploads_not_configured` when the gate is off) and `apps/web/src/app/api/admin/uploads/config/route.ts` (Plan A canonical §6: `GET` → `{ productImages: boolean }`, side-effect-free, no rate-limit consumption — this is the editor-mount gate probe, NOT an empty POST). Also read `apps/web/src/lib/api.ts` `apiFetch`: it forces `Content-Type: application/json` on any body, which breaks `FormData` — Step 4 fixes that so the upload flows through `apiFetch` and carries the `X-Chaty-Workspace` stale-tab assert header like every other admin write (and gets apiFetch's `workspace_changed` reload for free).

- [ ] **Step 2: Failing test for the pure move helper**

Create `apps/web/src/components/products/editor/media-model.test.ts`:

```ts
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
```

Run (env prefix as always): `pnpm --filter @chaty/web test -- media-model` → Expected: FAIL (module missing).

- [ ] **Step 3: Create `apps/web/src/components/products/editor/media-model.ts`**

```ts
/** Pure list-reorder helper shared by drag + keyboard reordering. */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return list;
  const clamped = Math.max(0, Math.min(list.length - 1, to));
  if (clamped === from) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(clamped, 0, item!);
  return next;
}
```

Run the test again → Expected: PASS.

- [ ] **Step 4: `apiFetch` FormData fix (`lib/api.ts`) + upload client (`lib/catalog.ts`)**

First, in `apps/web/src/lib/api.ts`, change `apiFetch`'s header block so a `FormData` body does NOT get a JSON `Content-Type` (the browser must write the multipart boundary itself); the `X-Chaty-Workspace` assert header and the `workspace_changed` reload are untouched:

```ts
    headers: {
      ...(init?.body && !(init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(assertedWorkspaceId
        ? { "X-Chaty-Workspace": assertedWorkspaceId }
        : {}),
      ...init?.headers,
    },
```

Then add the upload client + gate probe to `apps/web/src/lib/catalog.ts`:

```ts
import { apiFetch } from "@/lib/api"; // merge into the existing import from "@/lib/api"

/**
 * §6 catalog image upload — POST /api/admin/products/images (multipart).
 * Routed through `apiFetch` so the `X-Chaty-Workspace` stale-tab assert header
 * rides along like every other admin write (and a `workspace_changed` 409
 * triggers apiFetch's reload). `apiFetch` skips the JSON Content-Type for
 * FormData (Step 4 above), so the browser sets the multipart boundary itself.
 */
export async function uploadProductImage(file: File): Promise<{ url: string }> {
  const body = new FormData();
  body.append("file", file);
  return apiFetch<{ url: string }>("/api/admin/products/images", {
    method: "POST",
    body,
  });
}

/**
 * Uploads-gate probe — Plan A canonical §6: GET /api/admin/uploads/config →
 * { productImages }. Side-effect-free (no rate-limit consumption, unlike a
 * POST), so it is safe on every editor mount. Fail-open to "enabled" on a
 * network error — a real upload attempt still surfaces the 503 hint.
 */
export async function probeUploadsGate(): Promise<boolean> {
  try {
    const { productImages } = await apiFetch<{ productImages: boolean }>(
      "/api/admin/uploads/config",
    );
    return productImages;
  } catch {
    return true;
  }
}
```

- [ ] **Step 5: Create `apps/web/src/components/products/editor/card-media.tsx`**

```tsx
"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useFieldArray } from "react-hook-form";
import {
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { probeUploadsGate, uploadProductImage } from "@/lib/catalog";
import { cn } from "@/lib/utils";
import { moveItem } from "./media-model";
import type { EditorCardProps } from "./product-editor";

const URL_RE = /^https?:\/\/\S+$/i;

export function CardMedia({ form }: EditorCardProps) {
  const { control, register, getValues, setValue, formState } = form;
  const imagesArray = useFieldArray({ control, name: "images" });
  const [urlInput, setUrlInput] = React.useState("");
  const [uploading, setUploading] = React.useState(false);
  const [dragIndex, setDragIndex] = React.useState<number | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const gateQuery = useQuery({
    queryKey: ["uploads-gate"],
    queryFn: probeUploadsGate,
    staleTime: Infinity,
  });
  const uploadsEnabled = gateQuery.data === true;

  function addUrl() {
    const url = urlInput.trim();
    if (!URL_RE.test(url)) {
      toast.error("Enter a full image URL (https://…)");
      return;
    }
    imagesArray.append({ url, alt: "", variantKey: null });
    setUrlInput("");
  }

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    for (const file of Array.from(files)) {
      try {
        const { url } = await uploadProductImage(file);
        imagesArray.append({ url, alt: "", variantKey: null });
      } catch (error) {
        toast.error(
          error instanceof Error ? `${file.name}: ${error.message}` : `Could not upload ${file.name}`,
        );
      }
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  function move(from: number, to: number) {
    setValue("images", moveItem(getValues("images"), from, to), {
      shouldDirty: true,
    });
  }

  const rows = imagesArray.fields;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Media</CardTitle>
        <CardDescription>
          The first image is the featured image your agent and widget show.
          Drag to reorder.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
            <ImagePlus className="size-8 text-muted-foreground" aria-hidden />
            <p className="text-sm text-muted-foreground">
              No images yet — paste an image URL below
              {uploadsEnabled ? " or upload files" : ""}.
            </p>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {rows.map((row, index) => (
              <li
                key={row.id}
                draggable
                onDragStart={() => setDragIndex(index)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragIndex !== null && dragIndex !== index) move(dragIndex, index);
                  setDragIndex(null);
                }}
                onDragEnd={() => setDragIndex(null)}
                className={cn(
                  "flex gap-3 rounded-lg border border-border p-2",
                  dragIndex === index && "opacity-50",
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts */}
                <img
                  src={getValues(`images.${index}.url`)}
                  alt={getValues(`images.${index}.alt`) || ""}
                  className="size-20 shrink-0 cursor-grab rounded-md border border-border object-cover active:cursor-grabbing"
                  loading="lazy"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex items-center gap-1">
                    {index === 0 && <Badge variant="brand">Featured</Badge>}
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {getValues(`images.${index}.url`)}
                    </span>
                  </div>
                  <Input
                    aria-label={`Alt text for image ${index + 1}`}
                    placeholder="Alt text (what's in the picture?)"
                    className="h-8"
                    {...register(`images.${index}.alt`)}
                  />
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Move image ${index + 1} earlier`}
                      disabled={index === 0}
                      onClick={() => move(index, index - 1)}
                    >
                      <ChevronLeft aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Move image ${index + 1} later`}
                      disabled={index === rows.length - 1}
                      onClick={() => move(index, index + 1)}
                    >
                      <ChevronRight aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="ml-auto h-7 w-7 text-destructive"
                      aria-label={`Remove image ${index + 1}`}
                      onClick={() => imagesArray.remove(index)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {formState.errors.images && (
          <p role="alert" className="text-xs text-destructive">
            {formState.errors.images.message ??
              "One of the image URLs is invalid"}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addUrl();
              }
            }}
            placeholder="https://…/image.jpg"
            aria-label="Image URL"
            className="max-w-xs"
          />
          <Button variant="outline" onClick={addUrl}>
            <ImagePlus aria-hidden />
            Add by URL
          </Button>
          {uploadsEnabled ? (
            <>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                multiple
                className="sr-only"
                id="media-upload"
                onChange={(e) => void handleFiles(e.target.files)}
              />
              <Button
                variant="outline"
                disabled={uploading}
                onClick={() => fileRef.current?.click()}
              >
                <Upload aria-hidden />
                {uploading ? "Uploading…" : "Upload"}
              </Button>
            </>
          ) : gateQuery.isSuccess ? (
            <p className="text-xs text-muted-foreground">
              File upload isn't configured on this server — add images by URL.
            </p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 6: Mount in the editor**

In `product-editor.tsx`, add `import { CardMedia } from "./card-media";` and replace the `{/* Task 3 mounts <CardMedia /> here */}` comment with `<CardMedia form={form} product={product} />`.

- [ ] **Step 7: Typecheck + suite + commit**

Run: typecheck + full web suite (Global Constraints prefix). Expected: clean; +2 media-model tests.

```bash
git add apps/web/src/lib/catalog.ts apps/web/src/lib/api.ts apps/web/src/components/products/editor
git commit -m "feat(web): Media card — gallery reorder, alt text, URL add, S3-gated upload

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 4: Pricing + Inventory + Shipping cards

**Files:**
- Create: `apps/web/src/components/products/editor/tier-rows-editor.tsx` (shared with Task 5's matrix expander)
- Create: `apps/web/src/components/products/editor/card-pricing.tsx`
- Create: `apps/web/src/components/products/editor/card-inventory.tsx`
- Create: `apps/web/src/components/products/editor/card-shipping.tsx`
- Modify: `apps/web/src/components/products/editor/product-editor.tsx` (mount all three)

**Interfaces:**
- Consumes: form fields defined in Task 2 (`price/compareAtPrice/salePrice/saleStartsAt/saleEndsAt/tiers`, `sku/barcode/stockQty/backorder/soldIndividually/minOrderQty/maxOrderQty/qtyStep`, `weightG/lengthMm/widthMm/heightMm/requiresShipping/virtual`); `Checkbox` (Task 1).
- Produces: `<TierRowsEditor rows onChange errors? label />` (controlled, no form coupling — Task 5 reuses it per variant row), the three cards mounted.

- [ ] **Step 1: Create `apps/web/src/components/products/editor/tier-rows-editor.tsx`**

```tsx
"use client";

import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { EditorTierRow } from "./form-model";

interface TierRowsEditorProps {
  rows: EditorTierRow[];
  onChange: (rows: EditorTierRow[]) => void;
  /** Currency code, display-only next to unit price (stamped server-side, §1). */
  currency?: string;
  idPrefix: string;
}

/**
 * Quantity-price tiers editor (§7 Pricing). min_qty ≥ 1 — a qty-1 tier is
 * legal (CS-Cart emits them; §1 CHECK). The service stamps tier currency from
 * the variant, so rows are {minQty, unitPrice} only.
 */
export function TierRowsEditor({ rows, onChange, currency, idPrefix }: TierRowsEditorProps) {
  function set(index: number, patch: Partial<EditorTierRow>) {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">Quantity pricing</p>
        <Button
          variant="outline"
          size="sm"
          disabled={rows.length >= 20}
          onClick={() => onChange([...rows, { minQty: "", unitPrice: "" }])}
        >
          <Plus aria-hidden />
          Add tier
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Optional volume discounts — “from N units, each costs X”. The agent
          quotes the matching tier automatically.
        </p>
      ) : (
        rows.map((row, index) => (
          <div key={index} className="flex items-center gap-2">
            <label htmlFor={`${idPrefix}-minqty-${index}`} className="text-xs text-muted-foreground">
              From
            </label>
            <Input
              id={`${idPrefix}-minqty-${index}`}
              inputMode="numeric"
              placeholder="5"
              className="h-8 w-20 tabular-nums"
              value={row.minQty}
              onChange={(e) => set(index, { minQty: e.target.value })}
            />
            <label htmlFor={`${idPrefix}-unit-${index}`} className="text-xs text-muted-foreground">
              units, each
            </label>
            <Input
              id={`${idPrefix}-unit-${index}`}
              inputMode="decimal"
              placeholder="45.00"
              className="h-8 w-28 tabular-nums"
              value={row.unitPrice}
              onChange={(e) => set(index, { unitPrice: e.target.value })}
            />
            {currency && <span className="text-xs text-muted-foreground">{currency}</span>}
            <Button
              variant="ghost"
              size="icon"
              className="ml-auto h-7 w-7 text-destructive"
              aria-label={`Remove tier ${index + 1}`}
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            >
              <Trash2 aria-hidden />
            </Button>
          </div>
        ))
      )}
    </div>
  );
}
```

- [ ] **Step 2: Create `apps/web/src/components/products/editor/card-pricing.tsx`**

```tsx
"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import type { EditorCardProps } from "./product-editor";
import { TierRowsEditor } from "./tier-rows-editor";

export function CardPricing({ form, product }: EditorCardProps) {
  const {
    register,
    control,
    watch,
    formState: { errors },
  } = form;
  const productType = watch("productType");
  const currency = product?.currency;

  if (productType === "variable") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Pricing</CardTitle>
          <CardDescription>
            This is a variable product — prices, sales, and quantity tiers are
            set per variant in the Variants card below.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pricing</CardTitle>
        <CardDescription>
          {currency
            ? `All prices in ${currency} (your workspace currency).`
            : "Prices use your workspace currency."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Price" htmlFor="p-price" error={errors.price?.message}>
            <Input
              id="p-price"
              inputMode="decimal"
              placeholder="49.90"
              className="tabular-nums"
              aria-invalid={!!errors.price}
              {...register("price")}
            />
          </FormField>
          <FormField
            label="Compare-at price"
            htmlFor="p-compare"
            error={errors.compareAtPrice?.message}
            hint="Shown struck-through — the “was” price."
          >
            <Input
              id="p-compare"
              inputMode="decimal"
              className="tabular-nums"
              aria-invalid={!!errors.compareAtPrice}
              {...register("compareAtPrice")}
            />
          </FormField>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <FormField
            label="Sale price"
            htmlFor="p-sale"
            error={errors.salePrice?.message}
            hint="Active inside the window below (or always, if no window)."
          >
            <Input
              id="p-sale"
              inputMode="decimal"
              className="tabular-nums"
              aria-invalid={!!errors.salePrice}
              {...register("salePrice")}
            />
          </FormField>
          <FormField label="Sale starts" htmlFor="p-sale-start">
            <Input id="p-sale-start" type="datetime-local" {...register("saleStartsAt")} />
          </FormField>
          <FormField
            label="Sale ends"
            htmlFor="p-sale-end"
            error={errors.saleEndsAt?.message}
          >
            <Input
              id="p-sale-end"
              type="datetime-local"
              aria-invalid={!!errors.saleEndsAt}
              {...register("saleEndsAt")}
            />
          </FormField>
        </div>

        <Controller
          control={control}
          name="tiers"
          render={({ field }) => (
            <TierRowsEditor
              rows={field.value}
              onChange={field.onChange}
              currency={currency}
              idPrefix="p-tier"
            />
          )}
        />
        {Array.isArray(errors.tiers) && errors.tiers.some(Boolean) && (
          <p role="alert" className="text-xs text-destructive">
            Every tier needs a whole-number quantity (≥ 1) and a price like 45.00
          </p>
        )}
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 3: Create `apps/web/src/components/products/editor/card-inventory.tsx`**

```tsx
"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import type { EditorCardProps } from "./product-editor";

export function CardInventory({ form }: EditorCardProps) {
  const {
    register,
    control,
    watch,
    formState: { errors },
  } = form;
  const productType = watch("productType");
  const isVariable = productType === "variable";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Inventory &amp; ordering</CardTitle>
        {isVariable && (
          <CardDescription>
            SKU, barcode, and stock are per variant (Variants card). The
            backorder policy set here applies to every variant when you change
            it.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!isVariable && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <FormField
              label="SKU"
              htmlFor="p-sku"
              error={errors.sku?.message}
              hint="Used to match rows on CSV re-imports."
            >
              <Input id="p-sku" aria-invalid={!!errors.sku} {...register("sku")} />
            </FormField>
            <FormField label="Barcode" htmlFor="p-barcode" error={errors.barcode?.message}>
              <Input id="p-barcode" aria-invalid={!!errors.barcode} {...register("barcode")} />
            </FormField>
            <FormField
              label="Stock quantity"
              htmlFor="p-stock"
              error={errors.stockQty?.message}
              hint="Leave empty if untracked."
            >
              <Input
                id="p-stock"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.stockQty}
                {...register("stockQty")}
              />
            </FormField>
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="p-backorder">When out of stock</Label>
          <Select id="p-backorder" {...register("backorder")}>
            <option value="">Inherit tenant default</option>
            <option value="allow">Allow backorders</option>
            <option value="deny">Deny orders</option>
          </Select>
          <p className="text-xs text-muted-foreground">
            “Inherit” follows your workspace's allow-backorders setting —
            change it there once instead of per product.
          </p>
        </div>

        <label className="flex items-center gap-2 text-sm">
          <Controller
            control={control}
            name="soldIndividually"
            render={({ field }) => (
              <Checkbox checked={field.value} onChange={(e) => field.onChange(e.target.checked)} />
            )}
          />
          Sold individually (max 1 per order)
        </label>

        <div className="grid grid-cols-3 gap-4">
          <FormField label="Min qty" htmlFor="p-minq" error={errors.minOrderQty?.message}>
            <Input
              id="p-minq"
              inputMode="numeric"
              className="tabular-nums"
              aria-invalid={!!errors.minOrderQty}
              {...register("minOrderQty")}
            />
          </FormField>
          <FormField label="Max qty" htmlFor="p-maxq" error={errors.maxOrderQty?.message}>
            <Input
              id="p-maxq"
              inputMode="numeric"
              className="tabular-nums"
              aria-invalid={!!errors.maxOrderQty}
              {...register("maxOrderQty")}
            />
          </FormField>
          <FormField
            label="Qty step"
            htmlFor="p-step"
            error={errors.qtyStep?.message}
            hint="Order in multiples of…"
          >
            <Input
              id="p-step"
              inputMode="numeric"
              className="tabular-nums"
              aria-invalid={!!errors.qtyStep}
              {...register("qtyStep")}
            />
          </FormField>
        </div>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 4: Create `apps/web/src/components/products/editor/card-shipping.tsx`**

```tsx
"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import type { EditorCardProps } from "./product-editor";

/**
 * §7 Shipping. Units are FIXED and labeled: integer grams / millimeters —
 * no unit conversion anywhere in chaty (same contract as the CSV columns).
 * For variable products these values apply to every variant when edited
 * (per-variant divergence stays sync/CSV territory in v1.3).
 */
export function CardShipping({ form }: EditorCardProps) {
  const {
    register,
    control,
    watch,
    formState: { errors },
  } = form;
  const isVariable = watch("productType") === "variable";
  const virtual = watch("virtual");

  return (
    <Card>
      <CardHeader>
        <CardTitle>Shipping</CardTitle>
        {isVariable && (
          <CardDescription>
            Weight and dimensions entered here apply to every variant when you
            change them.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <label className="flex items-center gap-2 text-sm">
          <Controller
            control={control}
            name="requiresShipping"
            render={({ field }) => (
              <Checkbox checked={field.value} onChange={(e) => field.onChange(e.target.checked)} />
            )}
          />
          Requires shipping
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Controller
            control={control}
            name="virtual"
            render={({ field }) => (
              <Checkbox checked={field.value} onChange={(e) => field.onChange(e.target.checked)} />
            )}
          />
          Virtual product (service / download)
        </label>

        {!virtual && (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <FormField label="Weight (g)" htmlFor="p-weight" error={errors.weightG?.message}>
              <Input
                id="p-weight"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.weightG}
                {...register("weightG")}
              />
            </FormField>
            <FormField label="Length (mm)" htmlFor="p-length" error={errors.lengthMm?.message}>
              <Input
                id="p-length"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.lengthMm}
                {...register("lengthMm")}
              />
            </FormField>
            <FormField label="Width (mm)" htmlFor="p-width" error={errors.widthMm?.message}>
              <Input
                id="p-width"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.widthMm}
                {...register("widthMm")}
              />
            </FormField>
            <FormField label="Height (mm)" htmlFor="p-height" error={errors.heightMm?.message}>
              <Input
                id="p-height"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.heightMm}
                {...register("heightMm")}
              />
            </FormField>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 5: Mount all three in `product-editor.tsx`**

Add imports and replace the `{/* Task 4 mounts … */}` comment with:

```tsx
          <CardPricing form={form} product={product} />
          <CardInventory form={form} product={product} />
          <CardShipping form={form} product={product} />
```

- [ ] **Step 6: Typecheck + suite + commit**

Run: typecheck + full web suite (prefix). Expected: clean, count unchanged from Task 3 (no new pure modules).

```bash
git add apps/web/src/components/products/editor
git commit -m "feat(web): Pricing, Inventory and Shipping editor cards — sale windows, tiers, backorder inherit, g/mm units

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 5: Variants card — options editor, matrix generation, per-variant table

**Files:**
- Create: `apps/web/src/components/products/editor/variant-image-picker.tsx`
- Create: `apps/web/src/components/products/editor/card-variants.tsx`
- Modify: `apps/web/src/components/products/editor/product-editor.tsx` (mount)

**Interfaces:**
- Consumes: `variants-model.ts` helpers (Task 2), `TierRowsEditor` (Task 4), form fields `options`/`variants`, gallery URLs from form field `images`.
- Produces: `<CardVariants />` mounted; `<VariantImagePicker galleryUrls value onChange />`.

- [ ] **Step 1: Create `apps/web/src/components/products/editor/variant-image-picker.tsx`**

```tsx
"use client";

import { Check, ImageOff } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

interface VariantImagePickerProps {
  galleryUrls: string[];
  value: string; // "" = none
  onChange: (url: string) => void;
  label: string;
}

/** Pick one gallery image as this variant's image (thumbnail grid popover). */
export function VariantImagePicker({ galleryUrls, value, onChange, label }: VariantImagePickerProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        className="inline-flex size-9 items-center justify-center overflow-hidden rounded-md border border-border hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        {value ? (
          // eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts
          <img src={value} alt="" className="size-full object-cover" loading="lazy" />
        ) : (
          <ImageOff className="size-4 text-muted-foreground" aria-hidden />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56 p-2">
        {galleryUrls.length === 0 ? (
          <p className="px-1 py-1 text-xs text-muted-foreground">
            Add images in the Media card first.
          </p>
        ) : (
          <div className="grid grid-cols-4 gap-1.5">
            <button
              type="button"
              aria-label="No image"
              onClick={() => onChange("")}
              className={cn(
                "flex size-11 items-center justify-center rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                value === "" ? "border-brand" : "border-border hover:bg-accent",
              )}
            >
              <ImageOff className="size-4 text-muted-foreground" aria-hidden />
            </button>
            {galleryUrls.map((url) => (
              <button
                key={url}
                type="button"
                aria-label={`Use ${url}`}
                aria-pressed={value === url}
                onClick={() => onChange(url)}
                className={cn(
                  "relative size-11 overflow-hidden rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  value === url ? "border-brand" : "border-border",
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts */}
                <img src={url} alt="" className="size-full object-cover" loading="lazy" />
                {value === url && (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <Check className="size-4 text-white" aria-hidden />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
```

- [ ] **Step 2: Create `apps/web/src/components/products/editor/card-variants.tsx`**

```tsx
"use client";

import * as React from "react";
import { Controller, useFieldArray, useWatch } from "react-hook-form";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import type { EditorCardProps } from "./product-editor";
import type { EditorVariantRow } from "./form-model";
import { TierRowsEditor } from "./tier-rows-editor";
import { VariantImagePicker } from "./variant-image-picker";
import {
  buildCombos,
  MAX_OPTIONS,
  MAX_VARIANTS,
  parseOptions,
  syncVariantRows,
} from "./variants-model";

export function CardVariants({ form, product }: EditorCardProps) {
  const {
    register,
    control,
    getValues,
    setValue,
    formState: { errors },
  } = form;
  const productType = useWatch({ control, name: "productType" });
  const optionsArray = useFieldArray({ control, name: "options" });
  const watchedOptions = useWatch({ control, name: "options" });
  const watchedVariants = useWatch({ control, name: "variants" });
  const watchedImages = useWatch({ control, name: "images" });
  const [expanded, setExpanded] = React.useState<string | null>(null);

  const parsedOptions = React.useMemo(
    () => parseOptions(watchedOptions ?? []),
    [watchedOptions],
  );
  const comboSignature = React.useMemo(
    () => JSON.stringify(parsedOptions),
    [parsedOptions],
  );

  // Regenerate the matrix when options change, preserving typed data + ids.
  React.useEffect(() => {
    if (productType !== "variable") return;
    const next = syncVariantRows(getValues("variants"), buildCombos(parsedOptions));
    const currentSignature = getValues("variants").map((v) => v.comboKey).join("\n");
    const nextSignature = next.map((v) => v.comboKey).join("\n");
    if (currentSignature !== nextSignature) {
      setValue("variants", next, { shouldDirty: true });
    }
    // getValues/setValue are stable; parsedOptions captured via its signature
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productType, comboSignature]);

  if (productType !== "variable") return null;

  const optionNames = parsedOptions.map((option) => option.name);
  const variantRows: EditorVariantRow[] = watchedVariants ?? [];
  const galleryUrls = (watchedImages ?? [])
    .filter((img) => img.variantKey === null)
    .map((img) => img.url);
  const optionsError =
    (errors.options as { message?: string } | undefined)?.message ??
    (errors.options as { root?: { message?: string } } | undefined)?.root?.message;
  const variantsError =
    (errors.variants as { message?: string } | undefined)?.message ??
    (errors.variants as { root?: { message?: string } } | undefined)?.root?.message;
  const hasCellErrors =
    Array.isArray(errors.variants) && errors.variants.some((r) => r?.price || r?.salePrice);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Variants</CardTitle>
        <CardDescription>
          Options like Size or Color — every combination becomes a variant.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {/* Options editor */}
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Options</p>
            <Button
              variant="outline"
              size="sm"
              disabled={optionsArray.fields.length >= MAX_OPTIONS}
              onClick={() => optionsArray.append({ name: "", values: "" })}
            >
              <Plus aria-hidden />
              Add option
            </Button>
          </div>
          {optionsArray.fields.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Add options like <em>Size</em> or <em>Color</em> — every
              combination becomes a row below.
            </p>
          )}
          {optionsArray.fields.map((field, index) => (
            <div key={field.id} className="flex items-start gap-2">
              <div className="w-36 shrink-0">
                <Input
                  aria-label={`Option ${index + 1} name`}
                  placeholder="Size"
                  aria-invalid={!!errors.options?.[index]?.name}
                  {...register(`options.${index}.name`)}
                />
                {errors.options?.[index]?.name && (
                  <p className="mt-1 text-xs text-destructive">
                    {errors.options[index]?.name?.message}
                  </p>
                )}
              </div>
              <div className="flex-1">
                <Input
                  aria-label={`Option ${index + 1} values`}
                  placeholder="S, M, L"
                  aria-invalid={!!errors.options?.[index]?.values}
                  {...register(`options.${index}.values`)}
                />
                {errors.options?.[index]?.values ? (
                  <p className="mt-1 text-xs text-destructive">
                    {errors.options[index]?.values?.message}
                  </p>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">Comma-separated values</p>
                )}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove option ${index + 1}`}
                onClick={() => optionsArray.remove(index)}
              >
                <Trash2 aria-hidden />
              </Button>
            </div>
          ))}
          {optionsError && (
            <p role="alert" className="text-xs text-destructive">
              {optionsError}
            </p>
          )}
        </div>

        {/* Matrix */}
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <p className="text-sm font-medium">
              Variants{" "}
              <span className="font-normal text-muted-foreground tabular-nums">
                ({variantRows.length})
              </span>
            </p>
            {variantRows.length >= MAX_VARIANTS && (
              <p className="text-xs text-muted-foreground">
                Capped at {MAX_VARIANTS} variants
              </p>
            )}
          </div>
          {variantRows.length > 0 && (
            <div className="overflow-x-auto rounded-lg border border-border">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-10">Img</TableHead>
                    {optionNames.map((name) => (
                      <TableHead key={name}>{name}</TableHead>
                    ))}
                    <TableHead>Price</TableHead>
                    <TableHead>Sale</TableHead>
                    <TableHead>SKU</TableHead>
                    <TableHead>Barcode</TableHead>
                    <TableHead>Stock</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {variantRows.map((row, index) => (
                    <React.Fragment key={row.comboKey}>
                      <TableRow className={cn(expanded === row.comboKey && "border-b-0")}>
                        <TableCell>
                          {row.id ? (
                            <Controller
                              control={control}
                              name={`variants.${index}.imageUrl`}
                              render={({ field }) => (
                                <VariantImagePicker
                                  galleryUrls={galleryUrls}
                                  value={field.value}
                                  onChange={field.onChange}
                                  label={`Image for ${row.comboKey}`}
                                />
                              )}
                            />
                          ) : (
                            <span
                              className="inline-flex size-9 items-center justify-center rounded-md border border-dashed border-border text-[10px] text-muted-foreground"
                              title="Save first, then pick an image for this new variant"
                            >
                              —
                            </span>
                          )}
                        </TableCell>
                        {optionNames.map((name) => (
                          <TableCell key={name} className="whitespace-nowrap">
                            {row.optionValues[name] ?? "—"}
                          </TableCell>
                        ))}
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`Price for ${row.comboKey}`}
                            inputMode="decimal"
                            placeholder="49.90"
                            className="h-8 tabular-nums"
                            aria-invalid={!!errors.variants?.[index]?.price}
                            {...register(`variants.${index}.price`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`Sale price for ${row.comboKey}`}
                            inputMode="decimal"
                            className="h-8 tabular-nums"
                            aria-invalid={!!errors.variants?.[index]?.salePrice}
                            {...register(`variants.${index}.salePrice`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`SKU for ${row.comboKey}`}
                            className="h-8"
                            {...register(`variants.${index}.sku`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`Barcode for ${row.comboKey}`}
                            className="h-8"
                            {...register(`variants.${index}.barcode`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-20">
                          <Input
                            aria-label={`Stock for ${row.comboKey}`}
                            inputMode="numeric"
                            className="h-8 tabular-nums"
                            aria-invalid={!!errors.variants?.[index]?.stockQty}
                            {...register(`variants.${index}.stockQty`)}
                          />
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            aria-expanded={expanded === row.comboKey}
                            aria-label={`Sale window and tiers for ${row.comboKey}`}
                            onClick={() =>
                              setExpanded(expanded === row.comboKey ? null : row.comboKey)
                            }
                          >
                            {expanded === row.comboKey ? (
                              <ChevronUp aria-hidden />
                            ) : (
                              <ChevronDown aria-hidden />
                            )}
                          </Button>
                        </TableCell>
                      </TableRow>
                      {expanded === row.comboKey && (
                        <TableRow className="hover:bg-transparent">
                          <TableCell colSpan={optionNames.length + 7} className="bg-accent/30">
                            <div className="flex flex-col gap-3 py-1">
                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <label className="flex flex-col gap-1 text-xs font-medium">
                                  Sale starts
                                  <Input
                                    type="datetime-local"
                                    className="h-8"
                                    {...register(`variants.${index}.saleStartsAt`)}
                                  />
                                </label>
                                <label className="flex flex-col gap-1 text-xs font-medium">
                                  Sale ends
                                  <Input
                                    type="datetime-local"
                                    className="h-8"
                                    {...register(`variants.${index}.saleEndsAt`)}
                                  />
                                </label>
                              </div>
                              <Controller
                                control={control}
                                name={`variants.${index}.tiers`}
                                render={({ field }) => (
                                  <TierRowsEditor
                                    rows={field.value}
                                    onChange={field.onChange}
                                    currency={product?.currency}
                                    idPrefix={`v-${index}-tier`}
                                  />
                                )}
                              />
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </React.Fragment>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {(variantsError || hasCellErrors) && (
            <p role="alert" className="text-xs text-destructive">
              {variantsError ?? "Every variant needs a price like 49.90"}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 3: Mount in `product-editor.tsx`**

Add `import { CardVariants } from "./card-variants";` and replace the Task 5 comment with `<CardVariants form={form} product={product} />` (the card itself returns `null` for non-variable products).

- [ ] **Step 4: Typecheck + suite + commit**

Run: typecheck + full web suite (prefix). Expected: clean.

```bash
git add apps/web/src/components/products/editor
git commit -m "feat(web): Variants card — options → matrix, per-variant sale windows, tiers, image picker

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 6: Related products + SEO + Attributes + Translations cards

**Files:**
- Create: `apps/web/src/lib/translations.ts`
- Create: `apps/web/src/lib/translations.test.ts`
- Create: `apps/web/src/components/products/editor/card-related.tsx`
- Create: `apps/web/src/components/products/editor/card-seo.tsx`
- Create: `apps/web/src/components/products/editor/card-attributes.tsx`
- Create: `apps/web/src/components/products/editor/card-translations.tsx`
- Modify: `apps/web/src/components/products/editor/product-editor.tsx` (mount all four)

**Interfaces:**
- Consumes: `EditorCardProps`; `listProducts` (product search); `updateProduct` (relations save); §6 translations routes; `getTenant` (`@/lib/tenant`) + `PATCH /api/admin/tenant` for locales.
- Produces: `lib/translations.ts` exports `TranslationField`, `TranslationRow`, `listTranslations(entityType, entityId)`, `putTranslation(input)`, `deleteTranslation(input)`, `groupTranslations(rows, locales): Map<string, Partial<Record<TranslationField, TranslationRow>>>`, `readTenantLocales(settings): string[]`, `saveTenantLocales(locales: string[])`, `LOCALE_RE`. Tasks 7-9 do not consume this module; the promotions/categories/brands managers stay source-language in v1.3.

- [ ] **Step 1: Reconcile + failing tests**

Read Plan A's `apps/web/src/app/api/admin/translations/route.ts` — Plan A canonical §6: GET query `entityType`+`entityId` → `{ translations: TranslationRow[] }` (NOT `{ items }`); PUT `?entityType=&entityId=` with body `{ locale, field, text }` → the upserted manual row `{ locale, field, text, source, updatedAt }`; DELETE `?entityType=&entityId=&locale=&field=` (query params, no body) → `{ ok }`. Relations are written via the products PATCH `relations: Array<{ relatedProductId, relation, position, qty? }>`, replacing MANUAL rows only (synced rows are sync-owned, §3 run-tagged).

Create `apps/web/src/lib/translations.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  groupTranslations,
  LOCALE_RE,
  readTenantLocales,
  type TranslationRow,
} from "./translations";

const row = (locale: string, field: "name" | "description", text: string, source: "machine" | "manual" = "machine"): TranslationRow => ({
  locale,
  field,
  text,
  source,
  updatedAt: "2026-07-14T00:00:00.000Z",
});

describe("groupTranslations", () => {
  it("groups rows per enabled locale, keeping locales with no rows", () => {
    const grouped = groupTranslations(
      [row("ka", "name", "ფეხსაცმელი"), row("ka", "description", "ტყავის"), row("ru", "name", "Ботинки", "manual")],
      ["ka", "ru", "de"],
    );
    expect([...grouped.keys()]).toEqual(["ka", "ru", "de"]);
    expect(grouped.get("ka")!.name!.text).toBe("ფეხსაცმელი");
    expect(grouped.get("ru")!.name!.source).toBe("manual");
    expect(grouped.get("de")).toEqual({});
  });
  it("ignores rows for locales not enabled", () => {
    const grouped = groupTranslations([row("fr", "name", "x")], ["ka"]);
    expect(grouped.get("ka")).toEqual({});
    expect(grouped.has("fr")).toBe(false);
  });
});

describe("readTenantLocales / LOCALE_RE", () => {
  it("reads a valid locales array from settings, dropping junk", () => {
    expect(
      readTenantLocales({ locales: ["ka", "ru-RU", 5, "TOOLONGLOCALE!!", "de"] }),
    ).toEqual(["ka", "ru-ru", "de"]);
    expect(readTenantLocales({})).toEqual([]);
    expect(readTenantLocales(undefined)).toEqual([]);
  });
  it("LOCALE_RE matches BCP-47-ish lowercase 2-8 tags", () => {
    expect(LOCALE_RE.test("ka")).toBe(true);
    expect(LOCALE_RE.test("pt-br")).toBe(true);
    expect(LOCALE_RE.test("x")).toBe(false);
  });
});
```

Run (prefix): `pnpm --filter @chaty/web test -- translations` → Expected: FAIL.

- [ ] **Step 2: Create `apps/web/src/lib/translations.ts`**

```ts
/**
 * Client contract for §6 translations + the tenant `locales` setting (§5).
 *   GET    /api/admin/translations?entityType=&entityId=  → { translations }
 *   PUT    /api/admin/translations?entityType=&entityId=  body { locale, field, text }
 *                                     (manual override; source='manual')
 *   DELETE /api/admin/translations?entityType=&entityId=&locale=&field=
 *                                     (revert to machine — regenerated by the
 *                                     catalog-translate job on the next run)
 */
import { apiFetch } from "@/lib/api";
import type { TenantEnvelope } from "@/lib/tenant";

export type TranslationEntityType = "product" | "category" | "brand" | "promotion";
export type TranslationField = "name" | "description";

export const LOCALE_RE = /^[a-z]{2,8}(-[a-z0-9]{2,8})*$/;

export interface TranslationRow {
  locale: string;
  field: TranslationField;
  text: string;
  source: "machine" | "manual";
  updatedAt: string;
}

export function listTranslations(
  entityType: TranslationEntityType,
  entityId: string,
): Promise<{ translations: TranslationRow[] }> {
  const qs = new URLSearchParams({ entityType, entityId });
  return apiFetch<{ translations: TranslationRow[] }>(
    `/api/admin/translations?${qs}`,
  );
}

export interface TranslationKeyInput {
  entityType: TranslationEntityType;
  entityId: string;
  locale: string;
  field: TranslationField;
}

export function putTranslation(
  input: TranslationKeyInput & { text: string },
): Promise<TranslationRow> {
  // Plan A canonical §6: entity in the query, body is exactly { locale, field, text }.
  const qs = new URLSearchParams({
    entityType: input.entityType,
    entityId: input.entityId,
  });
  return apiFetch<TranslationRow>(`/api/admin/translations?${qs}`, {
    method: "PUT",
    body: JSON.stringify({
      locale: input.locale,
      field: input.field,
      text: input.text,
    }),
  });
}

export function deleteTranslation(
  input: TranslationKeyInput,
): Promise<{ ok: boolean }> {
  // Plan A canonical §6: DELETE identifies the row entirely by query params (no body).
  const qs = new URLSearchParams({
    entityType: input.entityType,
    entityId: input.entityId,
    locale: input.locale,
    field: input.field,
  });
  return apiFetch<{ ok: boolean }>(`/api/admin/translations?${qs}`, {
    method: "DELETE",
  });
}

/** Per-locale view model: locale → { name?, description? }. Pure — unit-tested. */
export function groupTranslations(
  rows: TranslationRow[],
  locales: string[],
): Map<string, Partial<Record<TranslationField, TranslationRow>>> {
  const out = new Map<string, Partial<Record<TranslationField, TranslationRow>>>();
  for (const locale of locales) out.set(locale, {});
  for (const row of rows) {
    const bucket = out.get(row.locale);
    if (bucket) bucket[row.field] = row;
  }
  return out;
}

/** Tolerant read of settings.locales (a passthrough record — validate here). */
export function readTenantLocales(
  settings: Record<string, unknown> | null | undefined,
): string[] {
  const raw = settings?.["locales"];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.toLowerCase())
    .filter((v) => LOCALE_RE.test(v))
    .slice(0, 10);
}

/** §5: locales is admin-editable tenant setting (≤10). */
export function saveTenantLocales(locales: string[]): Promise<TenantEnvelope> {
  return apiFetch<TenantEnvelope>("/api/admin/tenant", {
    method: "PATCH",
    body: JSON.stringify({ settings: { locales } }),
  });
}
```

Run the test again → Expected: PASS.

- [ ] **Step 3: Create `apps/web/src/components/products/editor/card-related.tsx`**

Edit-mode-only direct mutation (relations are not part of the big form — they save instantly, optimistic-free, and only MANUAL rows are writable):

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  listProducts,
  updateProduct,
  SOURCE_LABELS,
  type AdminProduct,
  type ProductRelation,
  type RelationType,
} from "@/lib/products";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { cn } from "@/lib/utils";
import { moveItem } from "./media-model";
import type { EditorCardProps } from "./product-editor";

const MANUAL_TABS: ReadonlyArray<{ value: RelationType; label: string }> = [
  { value: "upsell", label: "Upsells" },
  { value: "cross_sell", label: "Cross-sells" },
  { value: "related", label: "Related" },
];

export function CardRelated({ product }: EditorCardProps) {
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<RelationType>("upsell");
  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);

  const searchQuery = useQuery({
    queryKey: ["product-search", search],
    queryFn: () => listProducts({ search, page: 1, pageSize: 8, status: "active" }),
    enabled: search.length > 0,
  });

  const saveMutation = useMutation({
    mutationFn: (relations: ProductRelation[]) =>
      updateProduct(product!.id, {
        // RECONCILE: manual relations replacement — synced rows are untouched
        // server-side (§3 mark-and-sweep owns them).
        relations: relations.map((r, i) => ({
          relatedProductId: r.relatedProductId,
          relation: r.relation,
          position: i,
          ...(r.qty != null ? { qty: r.qty } : {}),
        })),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(["product", saved.id], saved);
      void queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save relations");
    },
  });

  if (!product) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Related products</CardTitle>
          <CardDescription>Available after the first save.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const relations = product.relations ?? []; // defense-in-depth: missing key → empty render, never a TypeError
  const manual = relations.filter((r) => r.source === "manual");
  const synced = relations.filter((r) => r.source !== "manual");
  const current = manual.filter((r) => r.relation === tab);
  const currentIds = new Set(current.map((r) => r.relatedProductId));

  function commit(nextForTab: ProductRelation[]) {
    saveMutation.mutate([
      ...manual.filter((r) => r.relation !== tab),
      ...nextForTab,
    ]);
  }
  function add(target: AdminProduct) {
    if (target.id === product!.id || currentIds.has(target.id)) return;
    commit([
      ...current,
      {
        relatedProductId: target.id,
        relatedProductName: target.name,
        relation: tab,
        position: current.length,
        qty: null,
        source: "manual",
      },
    ]);
    setSearchInput("");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Related products</CardTitle>
        <CardDescription>
          Upsells and cross-sells your agent may offer alongside this product.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div role="tablist" aria-label="Relation type" className="flex gap-1">
          {MANUAL_TABS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={cn(
                "rounded-full border px-3 py-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab === value
                  ? "border-transparent bg-brand-soft text-brand"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {current.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing here yet — search below to add products.
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {current.map((rel, index) => (
              <li
                key={rel.relatedProductId}
                className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  {rel.relatedProductName ?? rel.relatedProductId}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  aria-label="Move up"
                  disabled={index === 0 || saveMutation.isPending}
                  onClick={() => commit(moveItem(current, index, index - 1))}
                >
                  <ArrowUp aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  aria-label="Move down"
                  disabled={index === current.length - 1 || saveMutation.isPending}
                  onClick={() => commit(moveItem(current, index, index + 1))}
                >
                  <ArrowDown aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-destructive"
                  aria-label={`Remove ${rel.relatedProductName ?? "relation"}`}
                  disabled={saveMutation.isPending}
                  onClick={() => commit(current.filter((_, i) => i !== index))}
                >
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search products to add…"
            aria-label="Search products to relate"
            className="pl-8"
          />
        </div>
        {search.length > 0 && (
          <ul className="flex flex-col gap-1 rounded-md border border-border p-1">
            {searchQuery.isPending ? (
              <li className="px-2 py-1.5 text-sm text-muted-foreground">Searching…</li>
            ) : (searchQuery.data?.items ?? []).length === 0 ? (
              <li className="px-2 py-1.5 text-sm text-muted-foreground">No matches.</li>
            ) : (
              searchQuery.data!.items
                .filter((p) => p.id !== product.id)
                .map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      disabled={currentIds.has(p.id) || saveMutation.isPending}
                      onClick={() => add(p)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
                    >
                      <Plus className="size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    </button>
                  </li>
                ))
            )}
          </ul>
        )}

        {synced.length > 0 && (
          <div className="flex flex-col gap-1.5 border-t border-border pt-3">
            <p className="text-xs font-medium text-muted-foreground">
              From your store sync (managed by the next sync)
            </p>
            <ul className="flex flex-col gap-1">
              {synced.map((rel) => (
                <li
                  key={`${rel.relation}-${rel.relatedProductId}`}
                  className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground"
                >
                  <Badge variant="outline" className="capitalize">
                    {rel.relation.replace("_", " ")}
                  </Badge>
                  <span className="min-w-0 flex-1 truncate">
                    {rel.relatedProductName ?? rel.relatedProductId}
                  </span>
                  <Badge variant="outline">{SOURCE_LABELS[rel.source] ?? rel.source}</Badge>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 4: Create `apps/web/src/components/products/editor/card-seo.tsx`**

```tsx
"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { EditorCardProps } from "./product-editor";

export function CardSeo({ form }: EditorCardProps) {
  const {
    register,
    watch,
    formState: { errors },
  } = form;
  const name = watch("name");
  const slug = watch("slug");
  const metaTitle = watch("metaTitle");
  const metaDescription = watch("metaDescription");

  return (
    <Card>
      <CardHeader>
        <CardTitle>SEO</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormField
          label="Slug"
          htmlFor="p-slug"
          error={errors.slug?.message}
          hint="Lowercase letters, digits, hyphens. Left empty, it derives from the name."
        >
          <Input id="p-slug" placeholder="leather-ankle-boots" aria-invalid={!!errors.slug} {...register("slug")} />
        </FormField>
        <FormField label="Meta title" htmlFor="p-mtitle" error={errors.metaTitle?.message}>
          <Input id="p-mtitle" aria-invalid={!!errors.metaTitle} {...register("metaTitle")} />
        </FormField>
        <FormField label="Meta description" htmlFor="p-mdesc" error={errors.metaDescription?.message}>
          <Textarea id="p-mdesc" rows={3} aria-invalid={!!errors.metaDescription} {...register("metaDescription")} />
        </FormField>

        {/* Flat search-result preview */}
        <div className="rounded-lg border border-border p-3">
          <p className="truncate text-sm font-medium text-brand">
            {metaTitle || name || "Meta title preview"}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            /{slug || "product-slug"}
          </p>
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
            {metaDescription || "The meta description shows here."}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 5: Create `apps/web/src/components/products/editor/card-attributes.tsx`**

```tsx
"use client";

import { useFieldArray } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { EditorCardProps } from "./product-editor";

export function CardAttributes({ form }: EditorCardProps) {
  const {
    register,
    control,
    formState: { errors },
  } = form;
  const rows = useFieldArray({ control, name: "attributes" });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Attributes</CardTitle>
        <CardDescription>
          Facts your agent can cite — material, warranty, country of origin…
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {rows.fields.length === 0 && (
          <p className="text-sm text-muted-foreground">No attributes yet.</p>
        )}
        {rows.fields.map((field, index) => (
          <div key={field.id} className="flex items-start gap-2">
            <div className="w-36 shrink-0">
              <Input
                aria-label={`Attribute ${index + 1} name`}
                placeholder="Material"
                aria-invalid={!!errors.attributes?.[index]?.key}
                {...register(`attributes.${index}.key`)}
              />
              {errors.attributes?.[index]?.key && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.attributes[index]?.key?.message}
                </p>
              )}
            </div>
            <div className="flex-1">
              <Input
                aria-label={`Attribute ${index + 1} value`}
                placeholder="Full-grain leather"
                aria-invalid={!!errors.attributes?.[index]?.value}
                {...register(`attributes.${index}.value`)}
              />
              {errors.attributes?.[index]?.value && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.attributes[index]?.value?.message}
                </p>
              )}
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Remove attribute ${index + 1}`}
              onClick={() => rows.remove(index)}
            >
              <Trash2 aria-hidden />
            </Button>
          </div>
        ))}
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={rows.fields.length >= 40}
          onClick={() => rows.append({ key: "", value: "" })}
        >
          <Plus aria-hidden />
          Add attribute
        </Button>
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 6: Create `apps/web/src/components/products/editor/card-translations.tsx`**

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Languages, Plus, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { getTenant } from "@/lib/tenant";
import {
  deleteTranslation,
  groupTranslations,
  listTranslations,
  LOCALE_RE,
  putTranslation,
  readTenantLocales,
  saveTenantLocales,
  type TranslationField,
} from "@/lib/translations";
import type { EditorCardProps } from "./product-editor";

function LocalesEditor({ locales }: { locales: string[] }) {
  const queryClient = useQueryClient();
  const [input, setInput] = React.useState("");
  const mutation = useMutation({
    mutationFn: saveTenantLocales,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["tenant"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save languages");
    },
  });
  function add() {
    const locale = input.trim().toLowerCase();
    if (!LOCALE_RE.test(locale)) {
      toast.error("Use a short language tag like ka, ru, or pt-br");
      return;
    }
    if (locales.includes(locale)) return;
    if (locales.length >= 10) {
      toast.error("Up to 10 languages");
      return;
    }
    mutation.mutate([...locales, locale]);
    setInput("");
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {locales.map((locale) => (
        <Badge key={locale} variant="outline" className="gap-1 uppercase">
          {locale}
          <button
            type="button"
            aria-label={`Remove ${locale}`}
            disabled={mutation.isPending}
            onClick={() => mutation.mutate(locales.filter((l) => l !== locale))}
            className="cursor-pointer rounded-sm outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3" aria-hidden />
          </button>
        </Badge>
      ))}
      <Input
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        }}
        placeholder="ka"
        aria-label="Add a language tag"
        className="h-7 w-20"
      />
      <Button variant="outline" size="sm" onClick={add} disabled={mutation.isPending}>
        <Plus aria-hidden />
        Add
      </Button>
    </div>
  );
}

function FieldRow({
  productId,
  locale,
  field,
  sourceText,
  row,
}: {
  productId: string;
  locale: string;
  field: TranslationField;
  sourceText: string;
  row?: { text: string; source: "machine" | "manual" };
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const key = { entityType: "product" as const, entityId: productId, locale, field };

  const putMutation = useMutation({
    mutationFn: () => putTranslation({ ...key, text: draft.trim() }),
    onSuccess: async () => {
      toast.success("Override saved");
      setEditing(false);
      await queryClient.invalidateQueries({ queryKey: ["translations", productId] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save override");
    },
  });
  const revertMutation = useMutation({
    mutationFn: () => deleteTranslation(key),
    onSuccess: async () => {
      toast.success("Reverted — machine translation regenerates on the next run");
      await queryClient.invalidateQueries({ queryKey: ["translations", productId] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not revert");
    },
  });

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium capitalize text-muted-foreground">{field}</span>
        {row && (
          <Badge variant={row.source === "manual" ? "brand" : "outline"}>
            {row.source === "manual" ? "Manual" : "Machine"}
          </Badge>
        )}
        <span className="ml-auto flex gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDraft(row?.text ?? "");
              setEditing(true);
            }}
          >
            Override
          </Button>
          {row?.source === "manual" && (
            <Button
              variant="ghost"
              size="sm"
              disabled={revertMutation.isPending}
              onClick={() => revertMutation.mutate()}
            >
              <RotateCcw aria-hidden />
              Revert
            </Button>
          )}
        </span>
      </div>
      {editing ? (
        <div className="flex flex-col gap-2">
          <Textarea
            rows={field === "description" ? 4 : 2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={`${locale} ${field} override`}
            placeholder={sourceText}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={draft.trim() === "" || putMutation.isPending}
              onClick={() => putMutation.mutate()}
            >
              {putMutation.isPending ? "Saving…" : "Save override"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : row ? (
        <p className="text-sm">{row.text}</p>
      ) : (
        <p className="text-sm text-muted-foreground">
          Not translated yet — machine translation runs after the next save or
          nightly reconcile.
        </p>
      )}
    </div>
  );
}

export function CardTranslations({ product }: EditorCardProps) {
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant, staleTime: 60_000 });
  const locales = readTenantLocales(tenantQuery.data?.tenant.settings);

  const translationsQuery = useQuery({
    queryKey: ["translations", product?.id],
    queryFn: () => listTranslations("product", product!.id),
    enabled: product !== null && locales.length > 0,
  });

  if (!product) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Translations</CardTitle>
          <CardDescription>Available after the first save.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const grouped = groupTranslations(translationsQuery.data?.translations ?? [], locales);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Languages className="size-4" aria-hidden />
          Translations
        </CardTitle>
        <CardDescription>
          Machine translations are generated per enabled language; your manual
          overrides are never overwritten.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">Enabled languages</p>
          <LocalesEditor locales={locales} />
        </div>

        {locales.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Add a language above to start translating your catalog — the agent
            answers customers in the language they write in.
          </p>
        ) : translationsQuery.isPending ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : (
          [...grouped.entries()].map(([locale, fields]) => (
            <div key={locale} className="flex flex-col gap-3 rounded-lg border border-border p-3">
              <p className="text-sm font-semibold uppercase">{locale}</p>
              <FieldRow
                productId={product.id}
                locale={locale}
                field="name"
                sourceText={product.name}
                row={fields.name}
              />
              <FieldRow
                productId={product.id}
                locale={locale}
                field="description"
                sourceText={product.description ?? ""}
                row={fields.description}
              />
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
```

- [ ] **Step 7: Mount all four in `product-editor.tsx`**

Imports + replace the Task 6 comments: main column gains `<CardRelated form={form} product={product} />` and `<CardTranslations form={form} product={product} />`; side column gains `<CardSeo form={form} product={product} />` and `<CardAttributes form={form} product={product} />`.

- [ ] **Step 8: Typecheck + suite + commit**

Run: typecheck + full web suite (prefix). Expected: clean; +4 translations tests.

```bash
git add apps/web/src/lib/translations.ts apps/web/src/lib/translations.test.ts apps/web/src/components/products/editor
git commit -m "feat(web): Related, SEO, Attributes and Translations editor cards

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 7: Categories tree manager (/products/categories)

**Files:**
- Create: `apps/web/src/components/categories/categories-client.tsx`
- Create: `apps/web/src/app/(dashboard)/products/categories/page.tsx`

**Interfaces:**
- Consumes: `lib/catalog.ts` CRUD + `lib/catalog-tree.ts` (`flattenTree`, `descendantIds`), `CatalogNav`, `Dialog`, `Select`, `Badge`, `moveItem` (Task 3).
- Produces: the page; no exports consumed later.

- [ ] **Step 1: Create `apps/web/src/components/categories/categories-client.tsx`**

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, CornerDownRight, FolderTree, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { CatalogNav } from "@/components/products/catalog-nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createCategory,
  deleteCategory,
  listCategories,
  patchCategory,
  type CategoryNode,
} from "@/lib/catalog";
import {
  descendantIds,
  flattenTree,
  MAX_CATEGORY_DEPTH,
  type FlatCategory,
} from "@/lib/catalog-tree";
import { SOURCE_LABELS } from "@/lib/products";
import { cn } from "@/lib/utils";

interface EditState {
  mode: "create" | "edit";
  category: FlatCategory | null; // null for create
  name: string;
  parentId: string;
}

export function CategoriesClient() {
  const queryClient = useQueryClient();
  const treeQuery = useQuery({ queryKey: ["categories"], queryFn: listCategories });
  const tree = React.useMemo(() => treeQuery.data?.tree ?? [], [treeQuery.data]);
  const flat = React.useMemo(() => flattenTree(tree), [tree]);

  const [edit, setEdit] = React.useState<EditState | null>(null);
  const [deleting, setDeleting] = React.useState<FlatCategory | null>(null);
  const [dragCatId, setDragCatId] = React.useState<string | null>(null);

  async function invalidate() {
    await queryClient.invalidateQueries({ queryKey: ["categories"] });
  }
  const saveMutation = useMutation({
    mutationFn: (state: EditState) =>
      state.mode === "create"
        ? createCategory({
            name: state.name.trim(),
            parentId: state.parentId === "" ? null : state.parentId,
          })
        : patchCategory(state.category!.id, {
            name: state.name.trim(),
            parentId: state.parentId === "" ? null : state.parentId,
          }),
    onSuccess: async (_saved, state) => {
      toast.success(state.mode === "create" ? "Category created" : "Category saved");
      setEdit(null);
      await invalidate();
    },
    onError: (error) => {
      // 422 = cycle/depth rejection from the tree service (§1) — show verbatim.
      toast.error(error instanceof Error ? error.message : "Could not save category");
    },
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteCategory(id),
    onSuccess: async () => {
      toast.success("Category deleted — its subcategories moved up");
      setDeleting(null);
      await invalidate();
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete category");
    },
  });
  const reorderMutation = useMutation({
    mutationFn: ({ id, position }: { id: string; position: number }) =>
      patchCategory(id, { position }),
    onSuccess: invalidate,
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not reorder");
    },
  });

  /** Order within parent (§7): position swap shared by drag-drop and the keyboard buttons. */
  function swapPositions(a: FlatCategory, b: FlatCategory) {
    reorderMutation.mutate({ id: a.id, position: b.position });
    reorderMutation.mutate({ id: b.id, position: a.position });
  }
  function move(category: FlatCategory, delta: -1 | 1) {
    const siblings = flat.filter((c) => c.parentId === category.parentId);
    const index = siblings.findIndex((c) => c.id === category.id);
    const neighbor = siblings[index + delta];
    if (neighbor) swapPositions(category, neighbor);
  }

  const deletingChildren = deleting
    ? flat.filter((c) => c.parentId === deleting.id).length
    : 0;

  /** Valid new parents: not self, not own descendants, not deeper than the cap allows. */
  const parentOptions = React.useMemo(() => {
    if (!edit) return flat;
    if (edit.mode === "create") return flat.filter((c) => c.depth < MAX_CATEGORY_DEPTH - 1);
    const forbidden = descendantIds(tree, edit.category!.id);
    return flat.filter(
      (c) =>
        c.id !== edit.category!.id &&
        !forbidden.has(c.id) &&
        c.depth < MAX_CATEGORY_DEPTH - 1,
    );
  }, [edit, flat, tree]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Categories</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The tree your customers and agent browse — up to {MAX_CATEGORY_DEPTH} levels deep.
          </p>
        </div>
        <Button
          variant="brand"
          onClick={() => setEdit({ mode: "create", category: null, name: "", parentId: "" })}
        >
          <Plus aria-hidden />
          New category
        </Button>
      </div>

      <CatalogNav />

      {treeQuery.isPending ? (
        <Card>
          <CardContent className="flex flex-col gap-2 py-4">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : flat.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <FolderTree className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No categories yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Categories arrive automatically from your store sync, or start
                the tree yourself.
              </p>
            </div>
            <Button
              variant="brand"
              className="mt-2"
              onClick={() => setEdit({ mode: "create", category: null, name: "", parentId: "" })}
            >
              <Plus aria-hidden />
              New category
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="flex flex-col py-3">
            <ul className="flex flex-col">
              {flat.map((category) => {
                const siblings = flat.filter((c) => c.parentId === category.parentId);
                const siblingIndex = siblings.findIndex((c) => c.id === category.id);
                return (
                  <li
                    key={category.id}
                    draggable
                    onDragStart={() => setDragCatId(category.id)}
                    onDragOver={(e) => {
                      // Drops allowed only between SIBLINGS — reparenting goes
                      // through the edit dialog's parent select (tree service 422s guard it).
                      const dragged = flat.find((c) => c.id === dragCatId);
                      if (dragged && dragged.parentId === category.parentId) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const dragged = flat.find((c) => c.id === dragCatId);
                      if (dragged && dragged.id !== category.id && dragged.parentId === category.parentId) {
                        swapPositions(dragged, category);
                      }
                      setDragCatId(null);
                    }}
                    onDragEnd={() => setDragCatId(null)}
                    className={cn(
                      "group flex cursor-grab items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50 active:cursor-grabbing",
                      dragCatId === category.id && "opacity-50",
                    )}
                    style={{ paddingLeft: `${8 + category.depth * 24}px` }}
                  >
                    {category.depth > 0 && (
                      <CornerDownRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <span className="min-w-0 truncate text-sm font-medium">{category.name}</span>
                    <Badge variant="outline" className="tabular-nums">
                      {category.productCount}
                    </Badge>
                    {category.source !== "manual" && (
                      <Badge variant="outline">{SOURCE_LABELS[category.source] ?? category.source}</Badge>
                    )}
                    <span className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Move ${category.name} up`}
                        disabled={siblingIndex <= 0 || reorderMutation.isPending}
                        onClick={() => move(category, -1)}
                      >
                        <ChevronUp aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Move ${category.name} down`}
                        disabled={siblingIndex >= siblings.length - 1 || reorderMutation.isPending}
                        onClick={() => move(category, 1)}
                      >
                        <ChevronDown aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${category.name}`}
                        onClick={() =>
                          setEdit({
                            mode: "edit",
                            category,
                            name: category.name,
                            parentId: category.parentId ?? "",
                          })
                        }
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        aria-label={`Delete ${category.name}`}
                        onClick={() => setDeleting(category)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </span>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Create / edit dialog (rename + reparent via parent select) */}
      <Dialog open={edit !== null} onOpenChange={(open) => !open && setEdit(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{edit?.mode === "create" ? "New category" : "Edit category"}</DialogTitle>
            {edit?.mode === "edit" && (
              <DialogDescription>
                Renames update product data everywhere; moving a subtree keeps
                all product links.
              </DialogDescription>
            )}
          </DialogHeader>
          {edit && (
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                if (edit.name.trim() === "") {
                  toast.error("Enter a name");
                  return;
                }
                saveMutation.mutate(edit);
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="cat-name">Name</Label>
                <Input
                  id="cat-name"
                  value={edit.name}
                  maxLength={120}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="cat-parent">Parent</Label>
                <Select
                  id="cat-parent"
                  value={edit.parentId}
                  onChange={(e) => setEdit({ ...edit, parentId: e.target.value })}
                >
                  <option value="">Top level</option>
                  {parentOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {"\u00A0\u00A0".repeat(c.depth)}
                      {c.name}
                    </option>
                  ))}
                </Select>
                <p className="text-xs text-muted-foreground">
                  A category can't move into its own subtree, and the tree is
                  capped at {MAX_CATEGORY_DEPTH} levels.
                </p>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEdit(null)} disabled={saveMutation.isPending}>
                  Cancel
                </Button>
                <Button type="submit" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? "Saving…" : edit.mode === "create" ? "Create" : "Save"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete dialog — §1 semantics spelled out */}
      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
            <DialogDescription>
              <span className="tabular-nums">{deleting?.productCount ?? 0}</span>{" "}
              {deleting?.productCount === 1 ? "product is" : "products are"} in this
              category — they keep their other categories.
              {deletingChildren > 0 && (
                <>
                  {" "}
                  Its <span className="tabular-nums">{deletingChildren}</span>{" "}
                  {deletingChildren === 1 ? "subcategory moves" : "subcategories move"}{" "}
                  up one level.
                </>
              )}{" "}
              Promotions targeting only this category are switched off.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteMutation.isPending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id)}
            >
              {deleteMutation.isPending ? "Deleting…" : "Delete category"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
```

(Remote-deleted synced categories linger here by design — §3 no-sweep — visible with their source badge and product count, deletable manually through this dialog.)

- [ ] **Step 2: Create `apps/web/src/app/(dashboard)/products/categories/page.tsx`**

```tsx
import type { Metadata } from "next";

import { CategoriesClient } from "@/components/categories/categories-client";

export const metadata: Metadata = { title: "Categories" };

export default function CategoriesPage() {
  return <CategoriesClient />;
}
```

- [ ] **Step 3: Typecheck + suite + commit**

Run: typecheck + full web suite (prefix). Expected: clean.

```bash
git add apps/web/src/components/categories "apps/web/src/app/(dashboard)/products/categories"
git commit -m "feat(web): categories tree manager — create/rename/reparent/reorder/delete with §1 semantics surfaced

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 8: Brands manager (/products/brands)

**Files:**
- Create: `apps/web/src/components/brands/brands-client.tsx`
- Create: `apps/web/src/app/(dashboard)/products/brands/page.tsx`

**Interfaces:**
- Consumes: `lib/catalog.ts` brand CRUD, `CatalogNav`, UI primitives.
- Produces: the page.

- [ ] **Step 1: Create `apps/web/src/components/brands/brands-client.tsx`**

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BadgeCheck, ImageOff, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { CatalogNav } from "@/components/products/catalog-nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { createBrand, deleteBrand, listBrands, patchBrand, type Brand } from "@/lib/catalog";
import { SOURCE_LABELS } from "@/lib/products";

interface EditState {
  brand: Brand | null; // null = create
  name: string;
  logoUrl: string;
  description: string;
}

export function BrandsClient() {
  const queryClient = useQueryClient();
  const brandsQuery = useQuery({ queryKey: ["brands"], queryFn: listBrands });
  const brands = brandsQuery.data?.items ?? [];

  const [edit, setEdit] = React.useState<EditState | null>(null);
  const [deleting, setDeleting] = React.useState<Brand | null>(null);

  const saveMutation = useMutation({
    mutationFn: (state: EditState) => {
      const input = {
        name: state.name.trim(),
        logoUrl: state.logoUrl.trim() === "" ? null : state.logoUrl.trim(),
        description: state.description.trim() === "" ? null : state.description.trim(),
      };
      return state.brand ? patchBrand(state.brand.id, input) : createBrand(input);
    },
    onSuccess: async (_saved, state) => {
      toast.success(state.brand ? "Brand saved" : "Brand created");
      setEdit(null);
      await queryClient.invalidateQueries({ queryKey: ["brands"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save brand");
    },
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteBrand(id),
    onSuccess: async () => {
      toast.success("Brand deleted — products keep everything else");
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: ["brands"] });
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete brand");
    },
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Brands</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Brands your agent can filter and cite.
          </p>
        </div>
        <Button
          variant="brand"
          onClick={() => setEdit({ brand: null, name: "", logoUrl: "", description: "" })}
        >
          <Plus aria-hidden />
          New brand
        </Button>
      </div>

      <CatalogNav />

      {brandsQuery.isPending ? (
        <Card>
          <CardContent className="flex flex-col gap-2 py-4">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : brands.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <BadgeCheck className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No brands yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Brands arrive automatically from your store sync, or add them here.
              </p>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-14">Logo</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Description</TableHead>
                <TableHead>Source</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {brands.map((brand) => (
                <TableRow key={brand.id}>
                  <TableCell>
                    {brand.logoUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts
                      <img
                        src={brand.logoUrl}
                        alt=""
                        className="size-9 rounded-md border border-border object-contain"
                        loading="lazy"
                      />
                    ) : (
                      <span className="flex size-9 items-center justify-center rounded-md border border-border text-muted-foreground">
                        <ImageOff className="size-4" aria-hidden />
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="font-medium">{brand.name}</TableCell>
                  <TableCell className="max-w-72 truncate text-muted-foreground">
                    {brand.description ?? "—"}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">
                      {SOURCE_LABELS[brand.source] ?? brand.source}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${brand.name}`}
                        onClick={() =>
                          setEdit({
                            brand,
                            name: brand.name,
                            logoUrl: brand.logoUrl ?? "",
                            description: brand.description ?? "",
                          })
                        }
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        aria-label={`Delete ${brand.name}`}
                        onClick={() => setDeleting(brand)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <Dialog open={edit !== null} onOpenChange={(open) => !open && setEdit(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{edit?.brand ? "Edit brand" : "New brand"}</DialogTitle>
          </DialogHeader>
          {edit && (
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                if (edit.name.trim() === "") {
                  toast.error("Enter a name");
                  return;
                }
                saveMutation.mutate(edit);
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="brand-name">Name</Label>
                <Input
                  id="brand-name"
                  value={edit.name}
                  maxLength={255}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="brand-logo">Logo URL</Label>
                <Input
                  id="brand-logo"
                  type="url"
                  placeholder="https://…/logo.png"
                  value={edit.logoUrl}
                  onChange={(e) => setEdit({ ...edit, logoUrl: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="brand-desc">Description</Label>
                <Textarea
                  id="brand-desc"
                  rows={3}
                  value={edit.description}
                  onChange={(e) => setEdit({ ...edit, description: e.target.value })}
                />
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEdit(null)} disabled={saveMutation.isPending}>
                  Cancel
                </Button>
                <Button type="submit" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? "Saving…" : edit.brand ? "Save" : "Create"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
            <DialogDescription>
              Products keep everything else — their brand field is simply
              cleared, and promotions targeting only this brand are switched
              off.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteMutation.isPending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id)}
            >
              {deleteMutation.isPending ? "Deleting…" : "Delete brand"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
```

- [ ] **Step 2: Create `apps/web/src/app/(dashboard)/products/brands/page.tsx`**

```tsx
import type { Metadata } from "next";

import { BrandsClient } from "@/components/brands/brands-client";

export const metadata: Metadata = { title: "Brands" };

export default function BrandsPage() {
  return <BrandsClient />;
}
```

- [ ] **Step 3: Typecheck + suite + commit**

Run: typecheck + full web suite (prefix). Expected: clean.

```bash
git add apps/web/src/components/brands "apps/web/src/app/(dashboard)/products/brands"
git commit -m "feat(web): brands manager — table CRUD with logo urls

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 9: Promotions manager (/products/promotions) — every engine type authorable

**Files:**
- Create: `apps/web/src/lib/promotions.ts`
- Create: `apps/web/src/lib/promotions.test.ts`
- Create: `apps/web/src/components/promotions/scope-picker.tsx`
- Create: `apps/web/src/components/promotions/promotion-dialog.tsx`
- Create: `apps/web/src/components/promotions/promotions-client.tsx`
- Create: `apps/web/src/app/(dashboard)/products/promotions/page.tsx`

**Interfaces:**
- Consumes: §6 promotions routes; `lib/catalog.ts` (categories/brands for scopes), `listProducts` (product scope search), `localInputFromIso`/`isoFromLocalInput` (Task 2), `getTenant` (workspace currency), `CatalogNav`, `Checkbox`.
- Produces: `lib/promotions.ts` exports `PromotionType`, `PROMOTION_TYPES`, `PromoScope`, `PromotionAppliesTo`, `PromotionConfig`, `Promotion`, `PromotionInput`, `promoSummary(type, config): string`, `promoWindowStatus(startsAt, endsAt, now): "always" | "scheduled" | "live" | "expired"`, `appliesToNothing(promotion): boolean`, list/create/patch/delete calls.

- [ ] **Step 1: Reconcile + failing tests**

Read Plan A's `apps/web/src/app/api/admin/promotions/route.ts` + the promotions zod schemas in core: row fields are camelCase (`appliesTo`, `startsAt`, `endsAt`) AND — Plan A canonical §6 — the `config` INNER keys are **camelCase** too (`buyQty`, `buyScope`, `getQty`, `getScope`, `getPercent`, `minSubtotal`), matching Plan A's `z.strictObject` config schemas and the pricing engine. The scope object is `{ scope, ids? }`. These camelCase keys appear in `lib/promotions.ts` (`BxgyConfig`/`PromotionConfig`/`promoSummary`) AND `promotion-dialog.tsx` (`draftFrom`/`buildInput`) AND `lib/promotions.test.ts` — keep all three consistent.

Create `apps/web/src/lib/promotions.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  appliesToNothing,
  promoSummary,
  promoWindowStatus,
  type Promotion,
} from "./promotions";

describe("promoSummary", () => {
  it("renders every engine type", () => {
    expect(promoSummary("percent_off", { percent: 20 })).toBe("20% off");
    expect(promoSummary("amount_off", { amount: "5.00", currency: "GEL" })).toBe(
      "5.00 GEL off each",
    );
    expect(
      promoSummary("bxgy", {
        buyQty: 2,
        buyScope: { scope: "all" },
        getQty: 1,
        getScope: { scope: "all" },
        getPercent: 100,
      }),
    ).toBe("Buy 2, get 1 at 100% off");
    expect(promoSummary("cart_percent", { percent: 10 })).toBe("10% off the cart");
    expect(
      promoSummary("cart_percent", { percent: 10, minSubtotal: "100.00", currency: "GEL" }),
    ).toBe("10% off the cart over 100.00 GEL");
    expect(
      promoSummary("cart_amount", { amount: "15.00", currency: "GEL" }),
    ).toBe("15.00 GEL off the cart");
    expect(promoSummary("free_shipping", {})).toBe("Free shipping");
  });
});

describe("promoWindowStatus", () => {
  const now = new Date("2026-07-14T12:00:00Z");
  it("classifies windows", () => {
    expect(promoWindowStatus(null, null, now)).toBe("always");
    expect(promoWindowStatus("2026-08-01T00:00:00Z", null, now)).toBe("scheduled");
    expect(promoWindowStatus("2026-07-01T00:00:00Z", "2026-08-01T00:00:00Z", now)).toBe("live");
    expect(promoWindowStatus(null, "2026-07-01T00:00:00Z", now)).toBe("expired");
  });
});

describe("appliesToNothing", () => {
  const base: Promotion = {
    id: "pr1",
    name: "P",
    code: null,
    type: "percent_off",
    config: { percent: 10 },
    appliesTo: { scope: "products", ids: [] },
    startsAt: null,
    endsAt: null,
    active: false,
    source: "manual",
  };
  it("flags an id-scoped promo whose ids emptied (§1 delete semantics surface)", () => {
    expect(appliesToNothing(base)).toBe(true);
    expect(appliesToNothing({ ...base, appliesTo: { scope: "all" } })).toBe(false);
    expect(
      appliesToNothing({ ...base, appliesTo: { scope: "brands", ids: ["b1"] } }),
    ).toBe(false);
  });
});
```

Run (prefix): `pnpm --filter @chaty/web test -- promotions` → Expected: FAIL.

- [ ] **Step 2: Create `apps/web/src/lib/promotions.ts`**

```ts
/**
 * Client contract for §6 promotions. Config/applies_to inner keys are
 * snake_case exactly as the §2 engine schemas define them; money fields are
 * numeric(12,2) strings; `currency` is REQUIRED on amount-bearing configs
 * (§1) — the dialog stamps the workspace currency.
 */
import { apiFetch } from "@/lib/api";

export type PromotionType =
  | "percent_off"
  | "amount_off"
  | "bxgy"
  | "cart_percent"
  | "cart_amount"
  | "free_shipping";

export const PROMOTION_TYPES: ReadonlyArray<{ value: PromotionType; label: string }> = [
  { value: "percent_off", label: "Percent off products" },
  { value: "amount_off", label: "Amount off products" },
  { value: "bxgy", label: "Buy X get Y" },
  { value: "cart_percent", label: "Percent off the cart" },
  { value: "cart_amount", label: "Amount off the cart" },
  { value: "free_shipping", label: "Free shipping" },
];

export type PromoScope = "all" | "products" | "categories" | "brands";

export type PromotionAppliesTo =
  | { scope: "all" }
  | { scope: "products"; ids: string[] }
  | { scope: "categories"; ids: string[] }
  | { scope: "brands"; ids: string[] };

export interface BxgyConfig {
  buyQty: number;
  buyScope: PromotionAppliesTo;
  getQty: number;
  getScope: PromotionAppliesTo;
  getPercent: number;
}

export type PromotionConfig =
  | { percent: number } // percent_off
  | { amount: string; currency: string } // amount_off
  | BxgyConfig
  | { percent: number; minSubtotal?: string; currency?: string } // cart_percent
  | { amount: string; currency: string; minSubtotal?: string } // cart_amount
  | Record<string, never>; // free_shipping

export interface Promotion {
  id: string;
  name: string;
  code: string | null;
  type: PromotionType;
  config: PromotionConfig;
  appliesTo: PromotionAppliesTo;
  startsAt: string | null;
  endsAt: string | null;
  active: boolean;
  source: string;
}

export interface PromotionInput {
  name: string;
  code?: string | null;
  type: PromotionType;
  config: PromotionConfig;
  appliesTo: PromotionAppliesTo;
  startsAt?: string | null;
  endsAt?: string | null;
  active: boolean;
}

export function listPromotions(): Promise<{ items: Promotion[] }> {
  return apiFetch<{ items: Promotion[] }>("/api/admin/promotions");
}

export function createPromotion(input: PromotionInput): Promise<Promotion> {
  return apiFetch<Promotion>("/api/admin/promotions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function patchPromotion(id: string, input: PromotionInput): Promise<Promotion> {
  return apiFetch<Promotion>(`/api/admin/promotions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deletePromotion(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/promotions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

/** Human summary for the list + the agent-facing tone check. Pure — tested. */
export function promoSummary(type: PromotionType, config: PromotionConfig): string {
  switch (type) {
    case "percent_off": {
      const c = config as { percent: number };
      return `${c.percent}% off`;
    }
    case "amount_off": {
      const c = config as { amount: string; currency: string };
      return `${c.amount} ${c.currency} off each`;
    }
    case "bxgy": {
      const c = config as BxgyConfig;
      return `Buy ${c.buyQty}, get ${c.getQty} at ${c.getPercent}% off`;
    }
    case "cart_percent": {
      const c = config as { percent: number; minSubtotal?: string; currency?: string };
      return c.minSubtotal
        ? `${c.percent}% off the cart over ${c.minSubtotal} ${c.currency ?? ""}`.trim()
        : `${c.percent}% off the cart`;
    }
    case "cart_amount": {
      const c = config as { amount: string; currency: string; minSubtotal?: string };
      return c.minSubtotal
        ? `${c.amount} ${c.currency} off the cart over ${c.minSubtotal} ${c.currency}`
        : `${c.amount} ${c.currency} off the cart`;
    }
    case "free_shipping":
      return "Free shipping";
  }
}

export function promoWindowStatus(
  startsAt: string | null,
  endsAt: string | null,
  now: Date,
): "always" | "scheduled" | "live" | "expired" {
  const start = startsAt ? new Date(startsAt) : null;
  const end = endsAt ? new Date(endsAt) : null;
  if (end && end.getTime() < now.getTime()) return "expired";
  if (start && start.getTime() > now.getTime()) return "scheduled";
  return start || end ? "live" : "always";
}

/** §1: a promo whose ids array emptied (category/brand delete) is deactivated and must be SURFACED. */
export function appliesToNothing(promotion: Promotion): boolean {
  return promotion.appliesTo.scope !== "all" && promotion.appliesTo.ids.length === 0;
}
```

Run the test again → Expected: PASS.

- [ ] **Step 3: Create `apps/web/src/components/promotions/scope-picker.tsx`**

Shared by `appliesTo`, `buyScope`, and `getScope`:

```tsx
"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Search, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { listBrands, listCategories } from "@/lib/catalog";
import { flattenTree } from "@/lib/catalog-tree";
import { listProducts } from "@/lib/products";
import type { PromotionAppliesTo, PromoScope } from "@/lib/promotions";
import { useDebouncedValue } from "@/lib/use-debounced-value";

interface ScopePickerProps {
  label: string;
  value: PromotionAppliesTo;
  onChange: (value: PromotionAppliesTo) => void;
  /** Display names for already-selected products (id → name), kept by the parent. */
  productNames: ReadonlyMap<string, string>;
  onProductName: (id: string, name: string) => void;
  idPrefix: string;
}

export function ScopePicker({
  label,
  value,
  onChange,
  productNames,
  onProductName,
  idPrefix,
}: ScopePickerProps) {
  const categoriesQuery = useQuery({ queryKey: ["categories"], queryFn: listCategories, staleTime: 60_000 });
  const brandsQuery = useQuery({ queryKey: ["brands"], queryFn: listBrands, staleTime: 60_000 });
  const flat = React.useMemo(
    () => flattenTree(categoriesQuery.data?.tree ?? []),
    [categoriesQuery.data],
  );

  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);
  const productSearch = useQuery({
    queryKey: ["product-search", search],
    queryFn: () => listProducts({ search, page: 1, pageSize: 8, status: "active" }),
    enabled: value.scope === "products" && search.length > 0,
  });

  const ids = value.scope === "all" ? [] : value.ids;
  function setScope(scope: PromoScope) {
    onChange(scope === "all" ? { scope: "all" } : { scope, ids: [] });
  }
  function toggle(id: string) {
    if (value.scope === "all") return;
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
    onChange({ scope: value.scope, ids: next });
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        <Select
          aria-label={`${label} scope`}
          className="w-40"
          value={value.scope}
          onChange={(e) => setScope(e.target.value as PromoScope)}
        >
          <option value="all">All products</option>
          <option value="products">Specific products</option>
          <option value="categories">Categories (incl. subtree)</option>
          <option value="brands">Brands</option>
        </Select>
      </div>

      {value.scope === "categories" && (
        <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
          {flat.length === 0 ? (
            <p className="text-xs text-muted-foreground">No categories yet.</p>
          ) : (
            flat.map((c) => (
              <label
                key={c.id}
                className="flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 text-sm hover:bg-accent/50"
                style={{ paddingLeft: `${4 + c.depth * 16}px` }}
              >
                <Checkbox checked={ids.includes(c.id)} onChange={() => toggle(c.id)} />
                {c.name}
              </label>
            ))
          )}
        </div>
      )}

      {value.scope === "brands" && (
        <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
          {(brandsQuery.data?.items ?? []).length === 0 ? (
            <p className="text-xs text-muted-foreground">No brands yet.</p>
          ) : (
            brandsQuery.data!.items.map((b) => (
              <label
                key={b.id}
                className="flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 text-sm hover:bg-accent/50"
              >
                <Checkbox checked={ids.includes(b.id)} onChange={() => toggle(b.id)} />
                {b.name}
              </label>
            ))
          )}
        </div>
      )}

      {value.scope === "products" && (
        <div className="flex flex-col gap-2">
          {ids.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {ids.map((id) => (
                <Badge key={id} variant="outline" className="gap-1">
                  {productNames.get(id) ?? id.slice(0, 8)}
                  <button
                    type="button"
                    aria-label="Remove"
                    onClick={() => toggle(id)}
                    className="cursor-pointer rounded-sm outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              ))}
            </div>
          )}
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              id={`${idPrefix}-product-search`}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search products…"
              aria-label={`${label}: search products`}
              className="h-8 pl-8"
            />
          </div>
          {search.length > 0 && (
            <ul className="flex flex-col gap-0.5 rounded-md border border-border p-1">
              {productSearch.isPending ? (
                <li className="px-2 py-1 text-xs text-muted-foreground">Searching…</li>
              ) : (productSearch.data?.items ?? []).length === 0 ? (
                <li className="px-2 py-1 text-xs text-muted-foreground">No matches.</li>
              ) : (
                productSearch.data!.items.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      disabled={ids.includes(p.id)}
                      onClick={() => {
                        onProductName(p.id, p.name);
                        toggle(p.id);
                        setSearchInput("");
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
                    >
                      <Plus className="size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
```

- [ ] **Step 4: Create `apps/web/src/components/promotions/promotion-dialog.tsx`**

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { isoFromLocalInput, localInputFromIso } from "@/lib/format";
import { getTenant } from "@/lib/tenant";
import {
  createPromotion,
  patchPromotion,
  PROMOTION_TYPES,
  type BxgyConfig,
  type Promotion,
  type PromotionAppliesTo,
  type PromotionConfig,
  type PromotionInput,
  type PromotionType,
} from "@/lib/promotions";
import { ScopePicker } from "./scope-picker";

const PRICE_RE = /^\d{1,10}(\.\d{1,2})?$/;
const PERCENT_RE = /^\d{1,3}(\.\d{1,2})?$/;

interface DraftState {
  name: string;
  code: string;
  type: PromotionType;
  active: boolean;
  startsAt: string; // datetime-local
  endsAt: string;
  appliesTo: PromotionAppliesTo;
  // flat config fields (interpreted per type)
  percent: string;
  amount: string;
  minSubtotal: string;
  buyQty: string;
  getQty: string;
  getPercent: string;
  buyScope: PromotionAppliesTo;
  getScope: PromotionAppliesTo;
}

function draftFrom(promotion: Promotion | null): DraftState {
  const cfg = (promotion?.config ?? {}) as Record<string, unknown>;
  return {
    name: promotion?.name ?? "",
    code: promotion?.code ?? "",
    type: promotion?.type ?? "percent_off",
    active: promotion?.active ?? true,
    startsAt: localInputFromIso(promotion?.startsAt ?? null),
    endsAt: localInputFromIso(promotion?.endsAt ?? null),
    appliesTo: promotion?.appliesTo ?? { scope: "all" },
    percent: cfg["percent"] != null ? String(cfg["percent"]) : "",
    amount: typeof cfg["amount"] === "string" ? cfg["amount"] : "",
    minSubtotal: typeof cfg["minSubtotal"] === "string" ? cfg["minSubtotal"] : "",
    buyQty: cfg["buyQty"] != null ? String(cfg["buyQty"]) : "2",
    getQty: cfg["getQty"] != null ? String(cfg["getQty"]) : "1",
    getPercent: cfg["getPercent"] != null ? String(cfg["getPercent"]) : "100",
    buyScope: (cfg["buyScope"] as PromotionAppliesTo) ?? { scope: "all" },
    getScope: (cfg["getScope"] as PromotionAppliesTo) ?? { scope: "all" },
  };
}

/** Validate + assemble config per type; returns an error string or the input. */
function buildInput(draft: DraftState, currency: string): PromotionInput | string {
  if (draft.name.trim() === "") return "Enter a promotion name";
  const percent = () => {
    if (!PERCENT_RE.test(draft.percent)) return null;
    const n = Number.parseFloat(draft.percent);
    return n > 0 && n <= 100 ? n : null;
  };
  let config: PromotionConfig;
  switch (draft.type) {
    case "percent_off": {
      const p = percent();
      if (p === null) return "Percent must be between 0.01 and 100";
      config = { percent: p };
      break;
    }
    case "amount_off": {
      if (!PRICE_RE.test(draft.amount)) return "Enter an amount like 5.00";
      config = { amount: draft.amount, currency };
      break;
    }
    case "bxgy": {
      const buyQty = Number.parseInt(draft.buyQty, 10);
      const getQty = Number.parseInt(draft.getQty, 10);
      const getPercent = Number.parseInt(draft.getPercent, 10);
      if (!(buyQty >= 1)) return "Buy quantity must be ≥ 1";
      if (!(getQty >= 1)) return "Get quantity must be ≥ 1";
      if (!(getPercent >= 1 && getPercent <= 100)) return "Get % must be 1–100";
      config = {
        buyQty,
        buyScope: draft.buyScope,
        getQty,
        getScope: draft.getScope,
        getPercent,
      } satisfies BxgyConfig;
      break;
    }
    case "cart_percent": {
      const p = percent();
      if (p === null) return "Percent must be between 0.01 and 100";
      if (draft.minSubtotal !== "" && !PRICE_RE.test(draft.minSubtotal))
        return "Minimum subtotal must look like 100.00";
      config =
        draft.minSubtotal === ""
          ? { percent: p }
          : { percent: p, minSubtotal: draft.minSubtotal, currency };
      break;
    }
    case "cart_amount": {
      if (!PRICE_RE.test(draft.amount)) return "Enter an amount like 15.00";
      if (draft.minSubtotal !== "" && !PRICE_RE.test(draft.minSubtotal))
        return "Minimum subtotal must look like 100.00";
      config = {
        amount: draft.amount,
        currency,
        ...(draft.minSubtotal === "" ? {} : { minSubtotal: draft.minSubtotal }),
      };
      break;
    }
    case "free_shipping":
      config = {};
      break;
  }
  if (draft.appliesTo.scope !== "all" && draft.appliesTo.ids.length === 0)
    return "Pick at least one item for the applies-to scope (or use All products)";
  const startsAt = isoFromLocalInput(draft.startsAt);
  const endsAt = isoFromLocalInput(draft.endsAt);
  if (startsAt && endsAt && endsAt < startsAt) return "The window ends before it starts";
  return {
    name: draft.name.trim(),
    code: draft.code.trim() === "" ? null : draft.code.trim().toUpperCase(),
    type: draft.type,
    config,
    appliesTo: draft.appliesTo,
    startsAt,
    endsAt,
    active: draft.active,
  };
}

interface PromotionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null = create. */
  promotion: Promotion | null;
}

export function PromotionDialog({ open, onOpenChange, promotion }: PromotionDialogProps) {
  const queryClient = useQueryClient();
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant, staleTime: 60_000 });
  const currency =
    (tenantQuery.data?.tenant.settings["currency"] as string | undefined) ?? "GEL";

  const [draft, setDraft] = React.useState<DraftState>(draftFrom(null));
  const [productNames, setProductNames] = React.useState<Map<string, string>>(new Map());
  React.useEffect(() => {
    if (open) setDraft(draftFrom(promotion));
  }, [open, promotion]);

  const mutation = useMutation({
    mutationFn: (input: PromotionInput) =>
      promotion ? patchPromotion(promotion.id, input) : createPromotion(input),
    onSuccess: async () => {
      toast.success(promotion ? "Promotion saved" : "Promotion created");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["promotions"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save promotion");
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const built = buildInput(draft, currency);
    if (typeof built === "string") {
      toast.error(built);
      return;
    }
    mutation.mutate(built);
  }
  function set<K extends keyof DraftState>(key: K, value: DraftState[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }
  function noteName(id: string, name: string) {
    setProductNames((m) => new Map(m).set(id, name));
  }

  const showsAmount = draft.type === "amount_off" || draft.type === "cart_amount";
  const showsPercent = draft.type === "percent_off" || draft.type === "cart_percent";
  const showsMinSubtotal = draft.type === "cart_percent" || draft.type === "cart_amount";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{promotion ? "Edit promotion" : "New promotion"}</DialogTitle>
          <DialogDescription>
            Your agent only ever cites promotions stored here — it can never
            invent a discount.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pr-1 pb-1">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-name">Name</Label>
              <Input
                id="promo-name"
                value={draft.name}
                maxLength={200}
                placeholder="Summer sale"
                onChange={(e) => set("name", e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-type">Type</Label>
              <Select
                id="promo-type"
                value={draft.type}
                onChange={(e) => set("type", e.target.value as PromotionType)}
              >
                {PROMOTION_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {/* Per-type config */}
          {showsPercent && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-percent">Percent off</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="promo-percent"
                  inputMode="decimal"
                  className="w-28 tabular-nums"
                  placeholder="20"
                  value={draft.percent}
                  onChange={(e) => set("percent", e.target.value)}
                />
                <span className="text-sm text-muted-foreground">%</span>
              </div>
            </div>
          )}
          {showsAmount && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-amount">Amount off</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="promo-amount"
                  inputMode="decimal"
                  className="w-32 tabular-nums"
                  placeholder="5.00"
                  value={draft.amount}
                  onChange={(e) => set("amount", e.target.value)}
                />
                <span className="text-sm text-muted-foreground">{currency}</span>
              </div>
            </div>
          )}
          {showsMinSubtotal && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-minsub">Minimum cart subtotal (optional)</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="promo-minsub"
                  inputMode="decimal"
                  className="w-32 tabular-nums"
                  placeholder="100.00"
                  value={draft.minSubtotal}
                  onChange={(e) => set("minSubtotal", e.target.value)}
                />
                <span className="text-sm text-muted-foreground">{currency}</span>
              </div>
            </div>
          )}
          {draft.type === "bxgy" && (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-3 gap-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="promo-buyqty">Buy qty</Label>
                  <Input
                    id="promo-buyqty"
                    inputMode="numeric"
                    className="tabular-nums"
                    value={draft.buyQty}
                    onChange={(e) => set("buyQty", e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="promo-getqty">Get qty</Label>
                  <Input
                    id="promo-getqty"
                    inputMode="numeric"
                    className="tabular-nums"
                    value={draft.getQty}
                    onChange={(e) => set("getQty", e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="promo-getpct">Get % off (1–100)</Label>
                  <Input
                    id="promo-getpct"
                    inputMode="numeric"
                    className="tabular-nums"
                    value={draft.getPercent}
                    onChange={(e) => set("getPercent", e.target.value)}
                  />
                </div>
              </div>
              <ScopePicker
                label="Buy items must match"
                value={draft.buyScope}
                onChange={(v) => set("buyScope", v)}
                productNames={productNames}
                onProductName={noteName}
                idPrefix="buy"
              />
              <ScopePicker
                label="Get items must match"
                value={draft.getScope}
                onChange={(v) => set("getScope", v)}
                productNames={productNames}
                onProductName={noteName}
                idPrefix="get"
              />
              <p className="text-xs text-muted-foreground">
                The discount only applies to items already in the order — the
                agent may offer the eligible item, never add it silently.
              </p>
            </div>
          )}
          {draft.type === "free_shipping" && (
            <p className="text-sm text-muted-foreground">
              Surfaced by the agent as stored information. Delivery-fee quotes
              from your zones are unchanged in v1.3 — the agent presents the
              promotion, it doesn't zero out a fee.
            </p>
          )}

          {draft.type !== "bxgy" && (
            <ScopePicker
              label="Applies to"
              value={draft.appliesTo}
              onChange={(v) => set("appliesTo", v)}
              productNames={productNames}
              onProductName={noteName}
              idPrefix="applies"
            />
          )}
          {draft.type === "bxgy" && (
            <ScopePicker
              label="Applies to (candidate promotions filter)"
              value={draft.appliesTo}
              onChange={(v) => set("appliesTo", v)}
              productNames={productNames}
              onProductName={noteName}
              idPrefix="applies"
            />
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-start">Starts</Label>
              <Input
                id="promo-start"
                type="datetime-local"
                value={draft.startsAt}
                onChange={(e) => set("startsAt", e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-end">Ends</Label>
              <Input
                id="promo-end"
                type="datetime-local"
                value={draft.endsAt}
                onChange={(e) => set("endsAt", e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="promo-code">Coupon code (optional)</Label>
              <Input
                id="promo-code"
                value={draft.code}
                maxLength={64}
                placeholder="SUMMER20"
                className="uppercase"
                onChange={(e) => set("code", e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                With a code, the promotion only applies when the customer
                provides it. The agent can say a code exists but never reveals
                it.
              </p>
            </div>
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <Checkbox
                checked={draft.active}
                onChange={(e) => set("active", e.target.checked)}
              />
              Active
            </label>
          </div>

          <DialogFooter className="mt-2">
            <Button
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={mutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending}>
              {mutation.isPending ? "Saving…" : promotion ? "Save changes" : "Create promotion"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
```

- [ ] **Step 5: Create `apps/web/src/components/promotions/promotions-client.tsx`**

```tsx
"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BadgePercent, Pencil, Plus, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { CatalogNav } from "@/components/products/catalog-nav";
import { PromotionDialog } from "@/components/promotions/promotion-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  appliesToNothing,
  deletePromotion,
  listPromotions,
  patchPromotion,
  promoSummary,
  promoWindowStatus,
  type Promotion,
} from "@/lib/promotions";

function WindowBadge({ promotion }: { promotion: Promotion }) {
  const status = promoWindowStatus(promotion.startsAt, promotion.endsAt, new Date());
  if (status === "always") return <Badge variant="outline">Always on</Badge>;
  if (status === "live") return <Badge variant="success">Live</Badge>;
  if (status === "scheduled") return <Badge variant="warning">Scheduled</Badge>;
  return <Badge variant="secondary">Expired</Badge>;
}

export function PromotionsClient() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["promotions"], queryFn: listPromotions });
  const items = query.data?.items ?? [];

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Promotion | null>(null);
  const [deleting, setDeleting] = React.useState<Promotion | null>(null);

  const toggleMutation = useMutation({
    mutationFn: (promotion: Promotion) =>
      patchPromotion(promotion.id, {
        name: promotion.name,
        code: promotion.code,
        type: promotion.type,
        config: promotion.config,
        appliesTo: promotion.appliesTo,
        startsAt: promotion.startsAt,
        endsAt: promotion.endsAt,
        active: !promotion.active,
      }),
    // Optimistic — a toggle should feel instant; rolled back on error.
    onMutate: async (promotion) => {
      await queryClient.cancelQueries({ queryKey: ["promotions"] });
      const previous = queryClient.getQueryData<{ items: Promotion[] }>(["promotions"]);
      queryClient.setQueryData<{ items: Promotion[] }>(["promotions"], (old) =>
        old
          ? {
              items: old.items.map((p) =>
                p.id === promotion.id ? { ...p, active: !p.active } : p,
              ),
            }
          : old,
      );
      return { previous };
    },
    onError: (error, _promotion, context) => {
      if (context?.previous) queryClient.setQueryData(["promotions"], context.previous);
      toast.error(error instanceof Error ? error.message : "Could not update promotion");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["promotions"] }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deletePromotion(id),
    onSuccess: async () => {
      toast.success("Promotion deleted");
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: ["promotions"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete promotion");
    },
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Promotions</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Discounts your agent can cite and apply to order previews — never
            invented, always from here.
          </p>
        </div>
        <Button
          variant="brand"
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
        >
          <Plus aria-hidden />
          New promotion
        </Button>
      </div>

      <CatalogNav />

      {query.isPending ? (
        <Card>
          <CardContent className="flex flex-col gap-2 py-4">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <BadgePercent className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No promotions yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Create a discount and your agent starts quoting it in the same
                minute — percent off, buy-X-get-Y, cart discounts, free
                shipping.
              </p>
            </div>
            <Button
              variant="brand"
              className="mt-2"
              onClick={() => {
                setEditing(null);
                setDialogOpen(true);
              }}
            >
              <Plus aria-hidden />
              New promotion
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-16">Active</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Deal</TableHead>
                <TableHead>Code</TableHead>
                <TableHead>Window</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((promotion) => (
                <TableRow key={promotion.id}>
                  <TableCell>
                    <Checkbox
                      aria-label={`${promotion.name} active`}
                      checked={promotion.active}
                      onChange={() => toggleMutation.mutate(promotion)}
                    />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{promotion.name}</span>
                      {appliesToNothing(promotion) && (
                        <Badge variant="warning" className="gap-1">
                          <TriangleAlert className="size-3" aria-hidden />
                          Applies to nothing
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {promoSummary(promotion.type, promotion.config)}
                  </TableCell>
                  <TableCell>
                    {promotion.code ? (
                      <code className="rounded-sm bg-accent px-1.5 py-0.5 text-xs">
                        {promotion.code}
                      </code>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <WindowBadge promotion={promotion} />
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${promotion.name}`}
                        onClick={() => {
                          setEditing(promotion);
                          setDialogOpen(true);
                        }}
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        aria-label={`Delete ${promotion.name}`}
                        onClick={() => setDeleting(promotion)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <PromotionDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) setEditing(null);
        }}
        promotion={editing}
      />

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
            <DialogDescription>
              The agent stops citing it immediately. Orders that already
              recorded this promotion keep their adjustments.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteMutation.isPending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id)}
            >
              {deleteMutation.isPending ? "Deleting…" : "Delete promotion"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
```

- [ ] **Step 6: Create `apps/web/src/app/(dashboard)/products/promotions/page.tsx`**

```tsx
import type { Metadata } from "next";

import { PromotionsClient } from "@/components/promotions/promotions-client";

export const metadata: Metadata = { title: "Promotions" };

export default function PromotionsPage() {
  return <PromotionsClient />;
}
```

- [ ] **Step 7: Typecheck + suite + commit**

Run: typecheck + full web suite (prefix). Expected: clean; +3 promotions test blocks.

```bash
git add apps/web/src/lib/promotions.ts apps/web/src/lib/promotions.test.ts apps/web/src/components/promotions "apps/web/src/app/(dashboard)/products/promotions"
git commit -m "feat(web): promotions manager — all six engine types, scoped applies-to, windows, coupon codes

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

---

### Task 10: CSV columns, synced-product banner, old-dialog deletion, nav decision, final sweep

**Files:**
- Modify: `apps/web/src/lib/products.ts` (CSV_FIELDS + HEADER_GUESSES extension)
- Modify: `apps/web/src/lib/products-view.test.ts` (guess tests)
- Modify: `apps/web/src/components/products/csv-import-dialog.tsx` (copy: unit contract)
- Create: `apps/web/src/components/products/editor/synced-banner.tsx`
- Modify: `apps/web/src/components/products/editor/product-editor.tsx` (mount banner)
- Modify: `apps/web/src/components/onboarding/step-products.tsx` (drop the retired `ProductFormDialog`; "Add manually" links to `/products/new`)
- Delete: `apps/web/src/components/products/product-form-dialog.tsx`
- Delete: `apps/web/src/components/products/deactivate-dialog.tsx`

**Interfaces:**
- Consumes: `ProductCsvMapping` (type from `@chaty/core/csv` — Plan A extended `productCsvMappingSchema`); everything shipped in Tasks 1-9.
- Produces: nothing new — this task closes the spec surface and runs the full verification sweep.

- [ ] **Step 1: Reconcile + failing tests for the new header guesses**

Read the shipped `productCsvMappingSchema` in `packages/core/src/csv/import.ts` (or wherever Plan A put it) and use ITS exact keys below (assumed: `tags`, `barcode`, `weight_g`, `length_mm`, `width_mm`, `height_mm`, `sale_price`, `sale_starts_at`, `sale_ends_at`, `status`, `min_order_qty`, `max_order_qty`, `qty_step`; `category` now takes a `Parent > Child` path).

Append to `apps/web/src/lib/products-view.test.ts`:

```ts
import { CSV_FIELDS, guessCsvField } from "./products";

describe("v1.3 CSV mapping", () => {
  it("exposes the new explicit-unit columns", () => {
    const keys = CSV_FIELDS.map((f) => f.key);
    for (const key of [
      "tags",
      "barcode",
      "weight_g",
      "length_mm",
      "width_mm",
      "height_mm",
      "sale_price",
      "sale_starts_at",
      "sale_ends_at",
      "status",
      "min_order_qty",
      "max_order_qty",
      "qty_step",
    ]) {
      expect(keys).toContain(key);
    }
  });

  it("guesses only unit-explicit headers for weight/dims — a bare 'weight' must NOT map (no conversion exists)", () => {
    expect(guessCsvField("weight_g")).toBe("weight_g");
    expect(guessCsvField("Weight (g)")).toBe("weight_g");
    expect(guessCsvField("length_mm")).toBe("length_mm");
    expect(guessCsvField("weight")).toBeNull();
    expect(guessCsvField("length")).toBeNull();
  });

  it("guesses the other new columns", () => {
    expect(guessCsvField("Tags")).toBe("tags");
    expect(guessCsvField("GTIN")).toBe("barcode");
    expect(guessCsvField("global_unique_id")).toBe("barcode");
    expect(guessCsvField("Sale Price")).toBe("sale_price");
    expect(guessCsvField("date_on_sale_from")).toBe("sale_starts_at");
    expect(guessCsvField("Status")).toBe("status");
  });
});
```

Run (prefix): `pnpm --filter @chaty/web test -- products-view` → Expected: FAIL (new keys missing).

- [ ] **Step 2: Extend the CSV block in `apps/web/src/lib/products.ts`**

Replace `CSV_FIELDS` and `HEADER_GUESSES` with:

```ts
export const CSV_FIELDS = [
  { key: "name", label: "Name", required: true },
  { key: "price", label: "Price", required: true },
  { key: "sku", label: "SKU", required: false },
  { key: "description", label: "Description", required: false },
  { key: "brand", label: "Brand", required: false },
  { key: "category", label: "Category path (Parent > Child)", required: false },
  { key: "tags", label: "Tags (; separated)", required: false },
  { key: "stock_qty", label: "Stock quantity", required: false },
  { key: "image_url", label: "Image URL", required: false },
  { key: "barcode", label: "Barcode / GTIN", required: false },
  // Explicit-unit contract (§6): integer grams / millimeters, NO conversion —
  // a non-integer or negative value is a per-row import error.
  { key: "weight_g", label: "Weight (g, integer)", required: false },
  { key: "length_mm", label: "Length (mm, integer)", required: false },
  { key: "width_mm", label: "Width (mm, integer)", required: false },
  { key: "height_mm", label: "Height (mm, integer)", required: false },
  { key: "sale_price", label: "Sale price", required: false },
  { key: "sale_starts_at", label: "Sale starts (ISO 8601)", required: false },
  { key: "sale_ends_at", label: "Sale ends (ISO 8601)", required: false },
  { key: "status", label: "Status (draft/active/archived)", required: false },
  { key: "min_order_qty", label: "Min order qty", required: false },
  { key: "max_order_qty", label: "Max order qty", required: false },
  { key: "qty_step", label: "Qty step", required: false },
] as const;

export type CsvField = (typeof CSV_FIELDS)[number]["key"];

// Compile-time belt: every CSV_FIELDS key must exist on the core mapping
// schema — a typo here fails typecheck, not an import at 2am.
type _CsvKeysKnown = Exclude<CsvField, keyof ProductCsvMapping> extends never
  ? true
  : ["CSV_FIELDS key missing from core productCsvMappingSchema", Exclude<CsvField, keyof ProductCsvMapping>];
const _csvKeysKnown: _CsvKeysKnown = true;
void _csvKeysKnown;

const HEADER_GUESSES: Record<string, CsvField> = {
  name: "name",
  title: "name",
  product: "name",
  productname: "name",
  price: "price",
  regularprice: "price",
  amount: "price",
  sku: "sku",
  code: "sku",
  articul: "sku",
  description: "description",
  desc: "description",
  brand: "brand",
  vendor: "brand",
  manufacturer: "brand",
  category: "category",
  categories: "category",
  categorypath: "category",
  tags: "tags",
  tag: "tags",
  stock: "stock_qty",
  qty: "stock_qty",
  quantity: "stock_qty",
  stockqty: "stock_qty",
  instock: "stock_qty",
  image: "image_url",
  imageurl: "image_url",
  img: "image_url",
  picture: "image_url",
  barcode: "barcode",
  gtin: "barcode",
  ean: "barcode",
  upc: "barcode",
  globaluniqueid: "barcode",
  // Unit-explicit ONLY — a bare "weight"/"length" header is deliberately NOT
  // guessed: chaty does no unit conversion, so mapping an unknown-unit column
  // silently would corrupt data. The merchant must map it consciously.
  weightg: "weight_g",
  lengthmm: "length_mm",
  widthmm: "width_mm",
  heightmm: "height_mm",
  saleprice: "sale_price",
  specialprice: "sale_price",
  salestartsat: "sale_starts_at",
  dateonsalefrom: "sale_starts_at",
  saleendsat: "sale_ends_at",
  dateonsaleto: "sale_ends_at",
  status: "status",
  minorderqty: "min_order_qty",
  maxorderqty: "max_order_qty",
  qtystep: "qty_step",
};
```

(`guessCsvField` itself is unchanged — its `[^a-z]` normalization already turns "Weight (g)" into "weightg" and "date_on_sale_from" into "dateonsalefrom". If the shipped `ProductCsvMapping` lacks any assumed key, the `_CsvKeysKnown` belt fails typecheck — rename to the shipped key and update the test.)

Run the Step 1 tests again → Expected: PASS.

- [ ] **Step 3: Update the CSV dialog copy**

In `apps/web/src/components/products/csv-import-dialog.tsx`, replace the file-step helper text (`First row must be column headers. Rows import as simple products…`) with:

```tsx
              <span className="max-w-sm text-xs text-muted-foreground">
                First row must be column headers. Rows import as simple
                products in your workspace currency; re-imports update
                existing products by SKU. Weight and dimensions are integer
                grams / millimeters — no unit conversion. Category takes a
                path like “Shoes &gt; Boots”; tags are ;-separated.
              </span>
```

No other logic changes — the mapping UI renders `CSV_FIELDS` labels, which now carry the unit contract.

- [ ] **Step 4: Create `apps/web/src/components/products/editor/synced-banner.tsx` and mount it**

```tsx
import { RefreshCcw } from "lucide-react";

import { SOURCE_LABELS } from "@/lib/products";

/** §7: shown on products whose source is a sync platform. Flat warning tint. */
export function SyncedBanner({ source }: { source: string }) {
  if (source === "manual") return null;
  const platform = SOURCE_LABELS[source] ?? source;
  return (
    <div
      role="note"
      className="flex items-center gap-2.5 rounded-xl border border-border bg-warning/10 px-4 py-3 text-sm"
    >
      <RefreshCcw className="size-4 shrink-0 text-warning-foreground" aria-hidden />
      <p>
        <span className="font-medium">Managed by {platform}</span> — the next
        sync may overwrite manual edits.
      </p>
    </div>
  );
}
```

In `product-editor.tsx`: `import { SyncedBanner } from "./synced-banner";` and replace the Task 10 comment with `{product && <SyncedBanner source={product.source} />}`.

- [ ] **Step 4b: Rewire onboarding's product step off the retired dialog**

`apps/web/src/components/onboarding/step-products.tsx` still imports `ProductFormDialog` (line 8) and renders it (line 74) — Task 1 did NOT touch onboarding, so this is the last remaining importer and it must be rewired BEFORE the dialog can be deleted. Edit the file:
- delete `import { ProductFormDialog } from "@/components/products/product-form-dialog";` and the now-unused `const [formOpen, setFormOpen] = React.useState(false);`;
- delete the `<ProductFormDialog open={formOpen} onOpenChange={setFormOpen} product={null} />` render;
- repoint the "Add manually" button to the full-page editor: add `import { useRouter } from "next/navigation";` and `import type { Route } from "next";`, `const router = useRouter();`, and set the button's `onClick={() => router.push("/products/new" as Route)}` (the same idiom the products-list empty state uses at Task 1 Steps — Task 2 created `/products/new`, so it exists by Task 10);
- leave the `CsvImportDialog` usage and the product-count query untouched.

Verify: `grep -n "ProductFormDialog" apps/web/src/components/onboarding/step-products.tsx` returns nothing, and `pnpm --filter @chaty/web typecheck` stays clean.

- [ ] **Step 5: Delete the retired dialogs**

```bash
git rm apps/web/src/components/products/product-form-dialog.tsx apps/web/src/components/products/deactivate-dialog.tsx
grep -rn "ProductFormDialog\|DeactivateDialog\|product-form-dialog\|deactivate-dialog" /var/chaty/apps/web/src || echo CLEAN
```
Expected: `CLEAN` (Step 4b rewired onboarding's `step-products.tsx` — the last `ProductFormDialog` importer — to `/products/new`; Task 1 removed the products-list importers).

- [ ] **Step 6: Nav decision — verify, don't expand the rail**

The spec puts Categories/Brands/Promotions "where the design system puts secondary nav". Decision (locked in Task 1): the admin rail stays a single calm "Products" entry (DESIGN.md §6 — accent only on primary action + active nav; a 13-item rail is the anti-goal), and the `CatalogNav` pill tabs on all four `/products*` pages ARE the secondary nav. Verify: `SidebarNav`'s longest-prefix matcher in `apps/web/src/components/dashboard/shell.tsx` already highlights "Products" for `/products/categories|brands|promotions|new|[id]` (no `/settings`-style collision exists — no other NAV_ITEM starts with `/products`). Confirm all four pages render `<CatalogNav />` (products list Task 1, categories Task 7, brands Task 8, promotions Task 9; the editor deliberately doesn't — it has its own back-link header). No shell change needed; if the orchestrator overrules toward rail entries at review, it is a 3-line NAV_ITEMS diff, deferred.

- [ ] **Step 7: Full verification sweep**

Run, in order:

```bash
pnpm --filter @chaty/web typecheck
pnpm test:isolation
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
EMBEDDINGS_PROVIDER=fake MODEL_PROVIDER=mock ALLOW_FAKE_EMBEDDINGS=1 ALLOW_MOCK_MODEL=1 \
pnpm --filter @chaty/web test
pnpm --filter @chaty/web build
```

Expected: typecheck clean; isolation fully green (this plan added no routes, so both route-inventory guards must report no drift); web suite = Task 1 baseline + all tests added by Tasks 1-10 (catalog-tree 5, products-view 7+3 blocks, format 2, variants-model 5, form-model 5, media-model 2, translations 4, promotions 3 blocks); production build succeeds — the build is the proof that all new pages compile under Next 16's in-build type-check with `typedRoutes`.

- [ ] **Step 8: Commit**

```bash
git add apps/web/src/lib/products.ts apps/web/src/lib/products-view.test.ts apps/web/src/components/products apps/web/src/components/onboarding/step-products.tsx
git commit -m "feat(web): v1.3 CSV columns with explicit-unit headers, synced-product banner, retire dialog editor

Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>"
```

- [ ] **Step 9: Report the orchestrator's browser-smoke command (do NOT run it)**

The final task report must include, verbatim, for the orchestrator to run AFTER review (never by a task agent; prod `next start` owns :3000):

```bash
DATABASE_URL="$(grep '^DATABASE_URL=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_ADMIN="$(grep '^DATABASE_URL_ADMIN=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
DATABASE_URL_OPS="$(grep '^DATABASE_URL_OPS=' /var/chaty/.env | cut -d= -f2- | sed 's#/chaty$#/chaty_test#')" \
MODEL_PROVIDER=mock ALLOW_MOCK_MODEL=1 EMBEDDINGS_PROVIDER=fake ALLOW_FAKE_EMBEDDINGS=1 \
SENTRY_DSN= PORT=3100 BETTER_AUTH_URL=http://localhost:3100 \
pnpm dev
```

Smoke script for the orchestrator (desktop + ~375px viewport): list filters/sort/bulk-archive round-trip; create a variable product end-to-end (options → matrix → tiers in the expander → save → variant image pick after save); Media URL-add + reorder (upload hint appears when `UPLOADS_S3_*` is unset); category create-nested/reparent/delete (children move up, notice shown); brand CRUD; one promotion of each of the six types incl. a bxgy with scoped buy/get and a coded cart_percent, then the active toggle; translations card with a `ka` locale (override + revert); CSV import with the new columns mapped; a synced product (if `chaty_test` has one) shows the "Managed by {platform}" banner.

---

## Spec ambiguities resolved while planning (carried into the tasks)

1. **Envelope keys** — pinned by Plan A canonical §6: categories `{tree}`, brands/tags/promotions `{items}`, **translations `{translations}`** (PUT body `{locale,field,text}`; DELETE query `?…&locale=&field=`), per-product `priceRange` + per-variant `effectivePrice`/`onSale` on admin rows (rendered verbatim — the UI never derives a money range), `relatedProductName` on the product GET relations, and promotion `config` keys camelCase. `productCount` on tree nodes stays a repo-convention assumption (marked `// RECONCILE`), aligned in each task's Step 1; payload shapes are typechecked against `@chaty/core` types so drift fails the gate loudly.
2. **POST vs PATCH surface**: §6 extends only PATCH with the v1.3 fields → create mode saves via a create-then-patch composite; a PATCH failure after a successful POST lands the merchant on the editor with their basics saved (never silent loss).
3. **Uploads gate discovery**: Plan A canonical §6 adds `GET /api/admin/uploads/config` → `{ productImages }` — a side-effect-free probe (no rate-limit consumption, unlike an empty POST) fired on editor mount. The upload itself routes through `apiFetch` (which now skips the JSON Content-Type for `FormData`) so the `X-Chaty-Workspace` assert header attaches like every other admin write.
4. **Variable-product card-level fields** (backorder select, weight/dims live on VARIANTS in §1, but §7 puts them in Inventory/Shipping cards): for variable products they apply to every variant, and ONLY when the merchant actually edited them (react-hook-form dirtyFields → `PatchBuildOptions`), so synced per-variant values are never silently flattened by an unrelated save.
5. **Variant images**: schema-wise a variant image is a `product_images` row with `variant_id` → the matrix image picker chooses among gallery URLs and the payload emits `{url, variantId, position: 0}` rows; unsaved (id-less) variant rows can't carry one yet, shown as "save first".
6. **Per-variant sale windows and tiers** aren't in §7's matrix column list but are per-variant in §1 → they live in a per-row expander under the matrix (columns stay exactly price/sale/SKU/barcode/stock/image).
7. **Secondary nav placement**: rail stays one "Products" item (DESIGN.md calm-rail rule); `CatalogNav` pill tabs on the four catalog pages are the "Categories/Brands/Promotions entries".
8. **Locales management surface**: §5 makes `locales` an admin-editable tenant setting but §7 names no page for it → a compact inline editor inside the Translations card (PATCH `/api/admin/tenant` `settings.locales`), where the merchant already is when they need it.
9. **Relations authoring scope**: manual curation covers upsell/cross_sell/related; grouped_child/bundle_item are sync-composition types (§3) and render read-only with source badges.
10. **Promotion currency**: amount-bearing configs require `currency` (§1) → the dialog stamps the workspace currency and displays it read-only next to the amount (orders are single-currency; a free-text currency field would only manufacture `promo_currency_mismatch` skips).
11. **CSV auto-guessing for unit columns**: only unit-explicit headers (`weight_g`, "Weight (g)", …) are auto-guessed; a bare `weight`/`length` header is deliberately left unmapped because no conversion exists (§6) — mapping it silently would corrupt data.
12. **Bulk actions transport**: §6 defines no bulk endpoint → bulk activate/archive is a client-side `Promise.allSettled` fan-out of single PATCHes with a per-failure summary toast (10-50 rows/page — fine at admin scale).
13. **`POST /api/admin/translate/preview`** is "(ad-hoc)" in §6 and the §7 card is specced against GET/PUT/DELETE only → not consumed by this UI; machine rows come from the `catalog-translate` worker job. No merchant surface loses anything.
14. **§7 list "name+SKU count"**: rendered as the active-variant count under the product name (a variant IS a SKU-bearing unit; "3 variants" reads better than "3 SKUs" for simple products with one unit).
15. **Category drag semantics**: drops are accepted only between siblings (position swap); changing a node's PARENT via drag is deliberately not offered — reparenting goes through the edit dialog's parent select, where the forbidden targets (self/descendants/depth) are filtered visibly instead of drops mysteriously failing against the server's 422 cycle/depth guard.
