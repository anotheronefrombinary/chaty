/**
 * Pure CS-Cart mapping tests (§11.2) — no HTTP, no DB. Exercises price/stock,
 * feature→attribute mapping (incl. the brand lift and log-unmapped), and BOTH
 * variant mechanisms (option combinations + product-variation groups).
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildOptionIndex,
  featureValueToString,
  htmlToText,
  mapCombinationProduct,
  mapCombinationVariant,
  mapCsCartPrice,
  mapFeaturesToAttributes,
  mapSimpleProduct,
  mapStock,
  mapVariationGroup,
  toMoney,
  variationFeatureIds,
  variationGroupId,
} from "./map";
import type { CsCartCombination, CsCartOption, CsCartProduct } from "./types";

describe("toMoney / mapCsCartPrice", () => {
  it("normalizes money and surfaces list_price as compare-at only when higher", () => {
    expect(toMoney(9)).toBe("9");
    expect(toMoney("9.999")).toBe("10.00");
    expect(mapCsCartPrice("20.00", "25.00")).toEqual({ price: "20.00", compareAtPrice: "25.00" });
    expect(mapCsCartPrice("20.00", "20.00")).toEqual({ price: "20.00", compareAtPrice: null });
    expect(mapCsCartPrice("", "25.00")).toBeNull();
  });
});

describe("mapStock", () => {
  it("tracks by amount, but an untracked product is always in stock", () => {
    expect(mapStock("5", "B")).toEqual({ stockStatus: "in_stock", stockQty: 5 });
    expect(mapStock("0", "B")).toEqual({ stockStatus: "out_of_stock", stockQty: 0 });
    expect(mapStock("0", "D")).toEqual({ stockStatus: "in_stock", stockQty: 0 });
    expect(mapStock(undefined, "D")).toEqual({ stockStatus: "in_stock", stockQty: null });
  });
});

describe("htmlToText", () => {
  it("strips tags and decodes basic entities", () => {
    expect(htmlToText("<p>Soft &amp; warm</p>")).toBe("Soft & warm");
    expect(htmlToText("")).toBeNull();
  });
});

describe("featureValueToString", () => {
  const warn = vi.fn();
  it("reads text, select (variant), multi-select, and logs unknown types", () => {
    expect(featureValueToString({ feature_type: "T", value: "Machine wash" }, warn)).toBe("Machine wash");
    expect(featureValueToString({ feature_type: "S", variant: "Red" }, warn)).toBe("Red");
    expect(
      featureValueToString(
        { feature_type: "S", variant_id: 13, variants: { "13": { variant_id: 13, variant: "Blue" } } },
        warn,
      ),
    ).toBe("Blue");
    expect(
      featureValueToString({ feature_type: "M", variants: [{ variant: "A" }, { variant: "B" }] }, warn),
    ).toBe("A, B");
    const w = vi.fn();
    expect(featureValueToString({ feature_type: "Z", description: "Weird", value: "x" }, w)).toBeNull();
    expect(w).toHaveBeenCalledWith(expect.stringContaining("unmapped feature_type"));
  });
});

describe("mapFeaturesToAttributes", () => {
  it("lifts an E brand feature, excludes variation features, keeps the rest", () => {
    const product: CsCartProduct = {
      product_id: 1,
      product_features: {
        "7": { feature_id: 7, feature_type: "S", description: "Color", variant: "Red" },
        "8": { feature_id: 8, feature_type: "T", description: "Care", value: "Machine wash" },
        "9": { feature_id: 9, feature_type: "E", description: "Brand", variant: "Acme" },
      },
    };
    const { attributes, brand } = mapFeaturesToAttributes(product, new Set(["7"]), vi.fn());
    expect(brand).toBe("Acme");
    expect(attributes).toEqual({ Care: "Machine wash" }); // Color excluded, Brand lifted
  });
});

// ── Mechanism A: simple ──────────────────────────────────────────────────────

describe("mapSimpleProduct", () => {
  it("maps a simple product with one default variant", () => {
    const product: CsCartProduct = {
      product_id: 2,
      product: "Mug",
      product_code: "MUG",
      full_description: "<p>Nice</p>",
      price: "9.00",
      amount: "3",
      tracking: "B",
      category: "Drinkware",
    };
    const p = mapSimpleProduct(product, "GEL", vi.fn())!;
    expect(p.productType).toBe("simple");
    expect(p.currency).toBe("GEL");
    expect(p.category).toBe("Drinkware");
    expect(p.description).toBe("Nice");
    expect(p.variants).toHaveLength(1);
    expect(p.variants[0]).toMatchObject({ sku: "MUG", optionValues: {}, price: "9.00", stockStatus: "in_stock", stockQty: 3 });
  });

  it("skips a priceless product with a warning", () => {
    const warn = vi.fn();
    expect(mapSimpleProduct({ product_id: 3, product: "X" }, "USD", warn)).toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});

// ── Mechanism B: option combinations ─────────────────────────────────────────

const COMBO_OPTIONS: CsCartOption[] = [
  {
    option_id: 3,
    option_name: "Color",
    variants: [
      { variant_id: 12, variant_name: "Red", modifier: "0", modifier_type: "A" },
      { variant_id: 13, variant_name: "Blue", modifier: "2.00", modifier_type: "A" },
    ],
  },
  {
    option_id: 4,
    option_name: "Size",
    variants: [
      { variant_id: 17, variant_name: "M", modifier: "0", modifier_type: "A" },
      { variant_id: 18, variant_name: "L", modifier: "10", modifier_type: "P" },
    ],
  },
];

const COMBINATIONS: CsCartCombination[] = [
  { combination_hash: "h1", combination: { "3": "12", "4": "17" }, product_code: "TEE-RM", amount: 4 },
  { combination_hash: "h2", combination: { "3": "13", "4": "18" }, product_code: "TEE-BL", amount: 0 },
];

describe("buildOptionIndex + mapCombinationVariant", () => {
  it("applies absolute modifiers and LOGS a percentage modifier instead of guessing", () => {
    const warn = vi.fn();
    const index = buildOptionIndex(COMBO_OPTIONS);
    const v = mapCombinationVariant(COMBINATIONS[1]!, index, 20, "25.00", warn)!;
    expect(v.optionValues).toEqual({ Color: "Blue", Size: "L" });
    expect(v.price).toBe("22.00"); // 20 + 2 (Blue absolute); Size L (10%) NOT applied
    expect(v.compareAtPrice).toBe("25.00");
    expect(v.stockStatus).toBe("out_of_stock");
    expect(v.externalId).toBe("h2");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("percentage price modifier"));
  });

  it("logs and skips a pair referencing an unknown option/variant", () => {
    const warn = vi.fn();
    const index = buildOptionIndex(COMBO_OPTIONS);
    const v = mapCombinationVariant(
      { combination_hash: "h3", combination: { "3": "12", "99": "1" }, amount: 2 },
      index,
      20,
      null,
      warn,
    )!;
    expect(v.optionValues).toEqual({ Color: "Red" }); // unknown option 99 dropped
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unknown option 99"));
  });
});

describe("mapCombinationProduct", () => {
  it("maps one variant per combination and derives the product options", () => {
    const warn = vi.fn();
    const product: CsCartProduct = {
      product_id: 5,
      product: "Tee",
      price: "20.00",
      list_price: "25.00",
      has_options: "Y",
      product_features: {
        "9": { feature_id: 9, feature_type: "E", description: "Brand", variant: "Acme" },
        "8": { feature_id: 8, feature_type: "T", description: "Care", value: "Machine wash" },
      },
    };
    const p = mapCombinationProduct(product, COMBO_OPTIONS, COMBINATIONS, "USD", warn)!;
    expect(p.productType).toBe("variable");
    expect(p.brand).toBe("Acme");
    expect(p.attributes).toEqual({ Care: "Machine wash" });
    expect(p.options).toEqual([
      { name: "Color", values: ["Red", "Blue"] },
      { name: "Size", values: ["M", "L"] },
    ]);
    expect(p.variants).toHaveLength(2);
    expect(p.variants[0]).toMatchObject({ externalId: "h1", sku: "TEE-RM", optionValues: { Color: "Red", Size: "M" }, price: "20.00" });
    expect(p.variants[1]).toMatchObject({ externalId: "h2", price: "22.00" });
  });
});

// ── Mechanism C: product-variation groups ────────────────────────────────────

const GROUP_PARENT: CsCartProduct = {
  product_id: 10,
  product: "Shirt",
  product_code: "SH-RED",
  price: "30.00",
  amount: "5",
  tracking: "B",
  variation_group_id: 1,
  variation_parent_product_id: 10,
  variation_feature_ids: [7],
  product_features: {
    "7": { feature_id: 7, feature_type: "S", description: "Color", variant: "Red" },
    "9": { feature_id: 9, feature_type: "E", description: "Brand", variant: "Acme" },
  },
};
const GROUP_CHILD: CsCartProduct = {
  product_id: 11,
  product: "Shirt Blue",
  product_code: "SH-BLUE",
  price: "32.00",
  amount: "0",
  tracking: "B",
  variation_group_id: 1,
  variation_parent_product_id: 10,
  variation_feature_ids: [7],
  product_features: {
    "7": { feature_id: 7, feature_type: "S", description: "Color", variant: "Blue" },
    "9": { feature_id: 9, feature_type: "E", description: "Brand", variant: "Acme" },
  },
};

describe("mapVariationGroup", () => {
  it("collapses members to one product, features → option_values, parent = representative", () => {
    const warn = vi.fn();
    // pass children out of order to prove parent selection + id sort.
    const p = mapVariationGroup([GROUP_CHILD, GROUP_PARENT], "USD", warn)!;
    expect(p.externalId).toBe("10");
    expect(p.name).toBe("Shirt");
    expect(p.productType).toBe("variable");
    expect(p.brand).toBe("Acme");
    expect(p.attributes).toBeUndefined(); // only Color (variation) + Brand (lifted)
    expect(p.options).toEqual([{ name: "Color", values: ["Red", "Blue"] }]);
    expect(p.variants.map((v) => v.externalId)).toEqual(["10", "11"]);
    expect(p.variants[0]).toMatchObject({ sku: "SH-RED", optionValues: { Color: "Red" }, price: "30.00", stockStatus: "in_stock" });
    expect(p.variants[1]).toMatchObject({ sku: "SH-BLUE", optionValues: { Color: "Blue" }, price: "32.00", stockStatus: "out_of_stock" });
  });

  it("infers the variation feature when none is declared", () => {
    const warn = vi.fn();
    const { variation_feature_ids: _pIds, ...a } = GROUP_PARENT;
    const { variation_feature_ids: _cIds, ...b } = GROUP_CHILD;
    const p = mapVariationGroup([a, b], "USD", warn)!;
    expect(p.options).toEqual([{ name: "Color", values: ["Red", "Blue"] }]);
    expect(p.variants[1]!.optionValues).toEqual({ Color: "Blue" });
  });

  it("collapses a single-member group with no distinguishing feature to a simple product", () => {
    const warn = vi.fn();
    const lone: CsCartProduct = {
      product_id: 20,
      product: "Solo",
      price: "5.00",
      variation_group_id: 2,
      variation_parent_product_id: 20,
      product_features: {},
    };
    const p = mapVariationGroup([lone], "USD", warn)!;
    expect(p.productType).toBe("simple");
    expect(p.variants[0]!.optionValues).toEqual({});
  });

  it("logs a member missing its variation-feature value", () => {
    const warn = vi.fn();
    const child = { ...GROUP_CHILD, product_features: { "9": GROUP_CHILD.product_features!["9"]! } };
    mapVariationGroup([GROUP_PARENT, child], "USD", warn);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing feature 7 value"));
  });
});

describe("variationGroupId / variationFeatureIds", () => {
  it("treats 0/empty as no group and parses ids from array or comma string", () => {
    expect(variationGroupId({ product_id: 1, variation_group_id: 0 })).toBeNull();
    expect(variationGroupId({ product_id: 1, variation_group_id: "5" })).toBe("5");
    expect(variationFeatureIds({ product_id: 1, variation_feature_ids: "7, 8" })).toEqual(["7", "8"]);
    expect(variationFeatureIds({ product_id: 1, variation_feature_ids: [7, 8] })).toEqual(["7", "8"]);
  });
});
