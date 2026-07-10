/**
 * Pure tests for the shared catalog normalization helpers (§11.2). No DB.
 */
import { describe, expect, it } from "vitest";
import {
  normalizeCatalogAttributes,
  normalizeStoreCurrency,
  toCreateProductInput,
  toUpdateProductInput,
} from "./normalize";
import type { NormalizedProduct } from "./types";

describe("normalizeStoreCurrency", () => {
  it("uppercases valid ISO-4217 codes and rejects the rest", () => {
    expect(normalizeStoreCurrency("usd")).toBe("USD");
    expect(normalizeStoreCurrency(" eur ")).toBe("EUR");
    expect(normalizeStoreCurrency("GEL")).toBe("GEL");
    expect(normalizeStoreCurrency("US")).toBeNull();
    expect(normalizeStoreCurrency("dollars")).toBeNull();
    expect(normalizeStoreCurrency("")).toBeNull();
    expect(normalizeStoreCurrency(123)).toBeNull();
    expect(normalizeStoreCurrency(null)).toBeNull();
  });
});

describe("normalizeCatalogAttributes (reused product normalizer)", () => {
  it("lowercases keys AND values, keeping a _display copy when casing differs", () => {
    const out = normalizeCatalogAttributes({ Material: "Leather", Gender: "men" });
    expect(out["material"]).toBe("leather");
    expect(out["material_display"]).toBe("Leather");
    expect(out["gender"]).toBe("men");
    expect(out["gender_display"]).toBeUndefined();
  });
});

const simple: NormalizedProduct = {
  externalId: "W-1",
  name: "Red Mug",
  productType: "simple",
  currency: "EUR",
  attributes: { Material: "Ceramic" },
  variants: [{ externalId: "V-1", price: "9.99", stockStatus: "in_stock", stockQty: 10, optionValues: { ignored: "x" } }],
};

const variable: NormalizedProduct = {
  externalId: "W-2",
  name: "Tee",
  productType: "variable",
  options: [{ name: "Size", values: ["S", "M"] }],
  variants: [
    { externalId: "V-2", optionValues: { Size: "S" }, price: "19.99" },
    { externalId: "V-3", optionValues: { Size: "M" }, price: "19.99" },
  ],
};

describe("toCreateProductInput", () => {
  it("stamps source=platform + externalId and drops option values on a simple default variant", () => {
    const input = toCreateProductInput(simple, "woocommerce") as Record<string, any>;
    expect(input.source).toBe("woocommerce");
    expect(input.externalId).toBe("W-1");
    expect(input.productType).toBe("simple");
    expect(input.active).toBe(true);
    expect(input.attributes.material).toBe("ceramic");
    expect(input.variants).toHaveLength(1);
    // simple → optionValues stripped (the service rejects them otherwise).
    expect("optionValues" in input.variants[0]).toBe(false);
    expect(input.variants[0].price).toBe("9.99");
  });

  it("keeps normalized option values on variable variants", () => {
    const input = toCreateProductInput(variable, "shopify") as Record<string, any>;
    expect(input.variants).toHaveLength(2);
    expect(input.variants[0].optionValues).toEqual({ size: "s" });
    expect(input.variants[1].optionValues).toEqual({ size: "m" });
  });
});

describe("toUpdateProductInput", () => {
  it("omits identity fields (source/externalId/productType) and carries the full variant set", () => {
    const patch = toUpdateProductInput(variable, "variable") as Record<string, any>;
    expect("source" in patch).toBe(false);
    expect("externalId" in patch).toBe(false);
    expect("productType" in patch).toBe(false);
    expect(patch.active).toBe(true);
    expect(patch.variants).toHaveLength(2);
  });
});
