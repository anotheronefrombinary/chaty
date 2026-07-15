/**
 * Pure CS-Cart mapping tests (§11.2) — no HTTP, no DB. Exercises price/stock,
 * feature→attribute mapping (incl. the brand lift and log-unmapped), and BOTH
 * variant mechanisms (option combinations + product-variation groups).
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildOptionIndex,
  categoryIdList,
  type CsCartMapContext,
  cscartDimensionToMm,
  cscartWeightToGrams,
  featureValueToString,
  htmlToText,
  mapCategories,
  mapCombinationProduct,
  mapCombinationVariant,
  mapCsCartPrice,
  mapFeaturesToAttributes,
  mapQtyRules,
  mapSimpleProduct,
  mapStock,
  mapTiers,
  mapVariationGroup,
  phpSerializedNumber,
  toMoney,
  variationFeatureIds,
  variationGroupId,
} from "./map";
import type { CsCartCategory, CsCartCombination, CsCartOption, CsCartProduct } from "./types";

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

// ── v1.3 §3 growth: tiers, shipping units, php-serialized dims, categories ────

describe("mapTiers", () => {
  it("keeps default-group absolute tiers, warns+skips percentage rows, treats lower_limit 1 as legal", () => {
    const warn = vi.fn();
    const tiers = mapTiers(
      [
        { usergroup_id: 0, lower_limit: 1, price: "20.00" }, // legal minQty 1
        { lower_limit: 10, price: "18.00" }, // usergroup absent → default group
        { usergroup_id: 0, lower_limit: 5, percentage_discount: "10" }, // percentage → skipped
        { usergroup_id: 3, lower_limit: 10, price: "15.00" }, // non-default group → skipped
        { usergroup_id: 0, lower_limit: 20, price: "16.00" },
      ],
      warn,
    );
    // sorted ascending by minQty; percentage + non-default dropped.
    expect(tiers).toEqual([
      { minQty: 1, unitPrice: "20.00" },
      { minQty: 10, unitPrice: "18.00" },
      { minQty: 20, unitPrice: "16.00" },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("percentage_discount not applied"));
  });

  it("defaults an absent/<1 lower_limit to minQty 1 and returns [] for no prices", () => {
    expect(mapTiers([{ usergroup_id: 0, price: "9.00" }], vi.fn())).toEqual([{ minQty: 1, unitPrice: "9.00" }]);
    expect(mapTiers(undefined, vi.fn())).toEqual([]);
  });
});

describe("mapQtyRules", () => {
  it("maps min/max/step, dropping 0/absent", () => {
    expect(mapQtyRules({ product_id: 1, min_qty: 2, max_qty: 10, qty_step: 2 })).toEqual({ minQty: 2, maxQty: 10, qtyStep: 2 });
    expect(mapQtyRules({ product_id: 1, min_qty: 0, qty_step: 0 })).toEqual({});
  });
});

describe("phpSerializedNumber", () => {
  // a real-shaped CS-Cart shipping_params serialization.
  const SP =
    'a:5:{s:16:"min_items_in_box";i:1;s:15:"max_items_in_box";i:0;s:10:"box_length";i:30;s:9:"box_width";i:20;s:10:"box_height";s:2:"15";}';
  it("extracts int, and string-wrapped numeric fields from a real-shaped map", () => {
    expect(phpSerializedNumber(SP, "min_items_in_box")).toBe(1);
    expect(phpSerializedNumber(SP, "box_length")).toBe(30);
    expect(phpSerializedNumber(SP, "box_width")).toBe(20);
    expect(phpSerializedNumber(SP, "box_height")).toBe(15); // s:2:"15"
  });
  it("extracts a double field", () => {
    expect(phpSerializedNumber('a:1:{s:6:"weight";d:2.5;}', "weight")).toBe(2.5);
  });
  it("returns null for a missing key or garbage input", () => {
    expect(phpSerializedNumber(SP, "nope")).toBeNull();
    expect(phpSerializedNumber("not serialized at all", "box_length")).toBeNull();
    expect(phpSerializedNumber("", "box_length")).toBeNull();
  });
});

describe("cscartWeightToGrams / cscartDimensionToMm", () => {
  it("converts metric (default) and imperial store units", () => {
    expect(cscartWeightToGrams("2", "kg")).toBe(2000);
    expect(cscartWeightToGrams("2")).toBe(2000); // default kg
    expect(cscartWeightToGrams("1", "lbs")).toBe(454); // 453.59237 rounded
    expect(cscartWeightToGrams("0")).toBeNull();
    expect(cscartDimensionToMm("30", "cm")).toBe(300);
    expect(cscartDimensionToMm("30")).toBe(300); // default cm
    expect(cscartDimensionToMm("12", "in")).toBe(305); // 12×25.4 = 304.8 → 305
    expect(cscartDimensionToMm(null)).toBeNull();
  });
});

describe("categoryIdList / mapCategories", () => {
  const ctx: CsCartMapContext = {
    categoryById: new Map<string, CsCartCategory>([
      ["100", { category_id: 100, parent_id: 0, category: "Home" }],
      ["200", { category_id: 200, parent_id: 100, category: "Kitchen" }],
    ]),
  };
  it("orders main_category first, then category_ids, deduped, dropping 0/empty", () => {
    expect(categoryIdList({ product_id: 1, main_category: 200, category_ids: [100, 200, 0] })).toEqual(["200", "100"]);
    expect(categoryIdList({ product_id: 1, category_ids: "100, 200" })).toEqual(["100", "200"]);
  });
  it("resolves ids to name + parentExternalId via the tree, skipping unknown ids", () => {
    const refs = mapCategories({ product_id: 1, main_category: 200, category_ids: [100, 999] }, ctx);
    expect(refs).toEqual([
      { name: "Kitchen", externalId: "200", parentExternalId: "100" },
      { name: "Home", externalId: "100" },
    ]);
  });
});

describe("mapSimpleProduct (v1.3 detail fields)", () => {
  it("carries tiers, qty rules, free_shipping attribute, weight/box dims, and categories", () => {
    const warn = vi.fn();
    const ctx: CsCartMapContext = {
      categoryById: new Map<string, CsCartCategory>([["50", { category_id: 50, parent_id: 0, category: "Tools" }]]),
      weightUnit: "lbs",
      dimensionUnit: "in",
    };
    const product: CsCartProduct = {
      product_id: 8,
      product: "Hammer",
      price: "12.00",
      amount: "4",
      tracking: "B",
      main_category: 50,
      free_shipping: "Y",
      min_qty: 2,
      qty_step: 2,
      weight: "1", // 1 lb → 454 g
      shipping_params: 'a:3:{s:10:"box_length";i:10;s:9:"box_width";i:5;s:10:"box_height";i:5;}',
      prices: [{ usergroup_id: 0, lower_limit: 5, price: "10.00" }],
    };
    const p = mapSimpleProduct(product, "USD", warn, ctx)!;
    expect(p.attributes).toEqual({ free_shipping: "yes" });
    expect(p.minQty).toBe(2);
    expect(p.qtyStep).toBe(2);
    expect(p.categories).toEqual([{ name: "Tools", externalId: "50" }]);
    const v = p.variants[0]!;
    expect(v.tiers).toEqual([{ minQty: 5, unitPrice: "10.00" }]);
    expect(v.weightG).toBe(454);
    expect(v.lengthMm).toBe(254); // 10 in → 254 mm
    expect(v.widthMm).toBe(127);
    expect(v.heightMm).toBe(127);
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
