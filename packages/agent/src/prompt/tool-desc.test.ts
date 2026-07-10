/**
 * computeToolDesc — DB-backed. Runs against the local Postgres (DATABASE_URL,
 * RLS-bound chaty_app) with throwaway tenants removed via the tenants FK
 * cascade in afterAll. Builds a small Acme-style catalog through the sanctioned
 * @chaty/core write path (so §11.2 normalization applies) and asserts the §4
 * TENANT_TOOL_DESC line.
 */
import { createProduct, drizzleOperators } from "@chaty/core";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeToolDesc, computeToolDescParts, formatToolDesc } from "./tool-desc";

const db = getAppDb();
let tenantId: string;
/** A second tenant with a currency but no products — the empty-catalog case. */
let emptyTenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values([
      {
        name: "Acme Shoes (tool-desc test)",
        slug: `agent-tooldesc-${suffix}`,
        publicKey: `pk_test_agent_tooldesc_${suffix}`,
        settings: { currency: "USD" },
      },
      {
        name: "Empty Catalog (tool-desc test)",
        slug: `agent-tooldesc-empty-${suffix}`,
        publicKey: `pk_test_agent_tooldesc_empty_${suffix}`,
        settings: { currency: "USD" },
      },
    ])
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  emptyTenantId = rows[1]!.id;

  // Simple product: attributes with MIXED casing (material:"Leather", gender:"Men")
  // — normalizeAttributes lowercases the keys AND stores *_display copies; the
  // tool desc must surface the lowercase keys and EXCLUDE the _display copies.
  await createProduct(tenantId, {
    name: "Classic Leather Loafer",
    category: "loafers",
    attributes: { material: "Leather", gender: "Men" },
    variants: [{ price: "89.00", stockQty: 25 }],
  });

  // Variable product: options Size×Color (display casing preserved), category "running".
  await createProduct(tenantId, {
    name: "Trail Runner Pro",
    category: "running",
    productType: "variable",
    options: [
      { name: "Size", values: ["41", "42"] },
      { name: "Color", values: ["Red", "Black"] },
    ],
    variants: [
      { optionValues: { Size: "41", Color: "Red" }, price: "119.00", stockQty: 10 },
      { optionValues: { Size: "42", Color: "Black" }, price: "129.00", stockQty: 10 },
    ],
  });
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db
    .delete(tenants)
    .where(inArray(tenants.id, [tenantId, emptyTenantId].filter(Boolean)));
  await closePools();
});

describe("computeToolDescParts — distinct dimensions from the catalog (§4)", () => {
  it("collects lowercase attribute keys (no _display), display option names, and categories", async () => {
    const parts = await computeToolDescParts(tenantId);
    // attribute keys are the canonical lowercase forms, _display copies excluded, sorted
    expect(parts.attributeKeys).toEqual(["gender", "material"]);
    // option names keep display casing, sorted case-insensitively
    expect(parts.optionNames).toEqual(["Color", "Size"]);
    // categories, sorted
    expect(parts.categories).toEqual(["loafers", "running"]);
  });
});

describe("computeToolDesc — TENANT_TOOL_DESC line (§4)", () => {
  it("formats the seeded Acme catalog into the exact §4 shape", async () => {
    const desc = await computeToolDesc(tenantId);
    expect(desc).toBe(
      "Filterable attributes: gender, material · Options: Color, Size · Categories: loafers, running",
    );
  });

  it("is deterministic across recomputes (cache-friendly)", async () => {
    const a = await computeToolDesc(tenantId);
    const b = await computeToolDesc(tenantId);
    expect(b).toBe(a);
  });

  it("renders 'none' placeholders for an empty catalog", async () => {
    const desc = await computeToolDesc(emptyTenantId);
    expect(desc).toBe(
      "Filterable attributes: none · Options: none · Categories: none",
    );
  });
});

describe("formatToolDesc — pure assembly", () => {
  it("joins parts with the §4 separators", () => {
    expect(
      formatToolDesc({
        attributeKeys: ["material", "gender"],
        optionNames: ["Size", "Color"],
        categories: ["shoes", "bags"],
      }),
    ).toBe(
      "Filterable attributes: material, gender · Options: Size, Color · Categories: shoes, bags",
    );
  });

  it("uses 'none' for empty dimensions", () => {
    expect(
      formatToolDesc({ attributeKeys: [], optionNames: [], categories: [] }),
    ).toBe("Filterable attributes: none · Options: none · Categories: none");
  });
});
