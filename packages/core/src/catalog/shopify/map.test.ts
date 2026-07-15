/**
 * Pure Shopify mapping tests (§11.2) — no HTTP, no DB. Exercises the
 * price/compareAt/stock/option/metafield rules against realistic fixtures.
 */
import { describe, expect, it, vi } from "vitest";
import {
  cleanDescription,
  gidToId,
  mapInventoryPolicy,
  mapMetafields,
  mapShopifyPrice,
  mapShopifyProduct,
  mapShopifyStockStatus,
  mapVariant,
  shopifyWeightToGrams,
  toMoney,
} from "./map";
import type { ShopifyMetafieldNode, ShopifyProductNode, ShopifyVariantNode } from "./types";

describe("toMoney", () => {
  it("accepts canonical money strings and coerces the rest", () => {
    expect(toMoney("19.99")).toBe("19.99");
    expect(toMoney("20")).toBe("20");
    expect(toMoney(" 4.50 ")).toBe("4.50");
    expect(toMoney("9.999")).toBe("10.00");
    expect(toMoney("")).toBeNull();
    expect(toMoney(null)).toBeNull();
    expect(toMoney(undefined)).toBeNull();
    expect(toMoney("free")).toBeNull();
    expect(toMoney("-5")).toBeNull();
  });
});

describe("mapShopifyPrice — compareAtPrice → compare_at_price", () => {
  it("keeps price and surfaces a strictly-higher compareAt as compare_at", () => {
    expect(mapShopifyPrice("19.99", "25.00")).toEqual({ price: "19.99", compareAtPrice: "25.00" });
  });
  it("drops a compareAt that is not above price", () => {
    expect(mapShopifyPrice("25.00", "25.00")).toEqual({ price: "25.00", compareAtPrice: null });
    expect(mapShopifyPrice("25.00", "10.00")).toEqual({ price: "25.00", compareAtPrice: null });
    expect(mapShopifyPrice("25.00", null)).toEqual({ price: "25.00", compareAtPrice: null });
  });
  it("returns null when there is no usable price", () => {
    expect(mapShopifyPrice(null, "25.00")).toBeNull();
    expect(mapShopifyPrice("", "25.00")).toBeNull();
  });
});

describe("mapShopifyStockStatus", () => {
  it("maps availableForSale to the tri-state", () => {
    expect(mapShopifyStockStatus(true)).toBe("in_stock");
    expect(mapShopifyStockStatus(false)).toBe("out_of_stock");
    expect(mapShopifyStockStatus(null)).toBeUndefined();
    expect(mapShopifyStockStatus(undefined)).toBeUndefined();
  });
});

describe("gidToId", () => {
  it("extracts the numeric tail of a gid", () => {
    expect(gidToId("gid://shopify/Product/123")).toBe("123");
    expect(gidToId("gid://shopify/ProductVariant/456")).toBe("456");
    expect(gidToId("raw-id")).toBe("raw-id");
    expect(gidToId("")).toBe("");
    expect(gidToId(null)).toBe("");
  });
});

describe("cleanDescription", () => {
  it("collapses whitespace, caps length, and nulls empty", () => {
    expect(cleanDescription("  a   b\n c ")).toBe("a b c");
    expect(cleanDescription("")).toBeNull();
    expect(cleanDescription(null)).toBeNull();
    expect(cleanDescription("x".repeat(10_050))!.length).toBe(10_000);
  });
});

describe("mapMetafields → attributes", () => {
  it("keeps scalar + list types, joins lists, and drops reference/json blobs", () => {
    const nodes: ShopifyMetafieldNode[] = [
      { namespace: "custom", key: "material", value: "Leather", type: "single_line_text_field" },
      { namespace: "custom", key: "weight_g", value: "250", type: "number_integer" },
      { namespace: "custom", key: "tags", value: '["a","b"]', type: "list.single_line_text_field" },
      { namespace: "custom", key: "linked", value: "gid://shopify/Product/9", type: "product_reference" },
      { namespace: "custom", key: "blob", value: '{"x":1}', type: "json" },
      { namespace: "custom", key: "empty", value: "  ", type: "single_line_text_field" },
    ];
    expect(mapMetafields(nodes)).toEqual({ material: "Leather", weight_g: "250", tags: "a, b" });
  });
});

const SIMPLE_MUG: ShopifyProductNode = {
  id: "gid://shopify/Product/10",
  title: "Ceramic Mug",
  description: "Nice mug",
  handle: "ceramic-mug",
  productType: "Mugs",
  vendor: "Acme",
  status: "ACTIVE",
  onlineStoreUrl: "https://shop.example.com/products/ceramic-mug",
  hasOnlyDefaultVariant: true,
  category: { name: "Drinkware" },
  featuredImage: { url: "https://cdn.example.com/mug.jpg" },
  options: [{ name: "Title", optionValues: [{ name: "Default Title" }] }],
  metafields: {
    edges: [
      { node: { namespace: "custom", key: "material", value: "ceramic", type: "single_line_text_field" } },
      { node: { namespace: "custom", key: "ref", value: "gid://shopify/Product/9", type: "product_reference" } },
    ],
    pageInfo: { hasNextPage: false },
  },
};

const MUG_VARIANT: ShopifyVariantNode = {
  id: "gid://shopify/ProductVariant/100",
  sku: "MUG",
  price: "9.99",
  compareAtPrice: null,
  inventoryQuantity: 5,
  availableForSale: true,
  selectedOptions: [{ name: "Title", value: "Default Title" }],
};

const VARIABLE_TEE: ShopifyProductNode = {
  id: "gid://shopify/Product/22",
  title: "Tee",
  status: "ACTIVE",
  productType: "Shirts",
  vendor: "Acme",
  hasOnlyDefaultVariant: false,
  onlineStoreUrl: "https://shop.example.com/products/tee",
  options: [{ name: "Size", optionValues: [{ name: "S" }, { name: "M" }] }],
  metafields: { edges: [], pageInfo: { hasNextPage: false } },
};

const TEE_VARIANTS: ShopifyVariantNode[] = [
  {
    id: "gid://shopify/ProductVariant/101",
    sku: "TEE-S",
    price: "20.00",
    compareAtPrice: null,
    inventoryQuantity: 4,
    availableForSale: true,
    selectedOptions: [{ name: "Size", value: "S" }],
  },
  {
    id: "gid://shopify/ProductVariant/102",
    sku: "TEE-M",
    price: "19.99",
    compareAtPrice: "25.00",
    inventoryQuantity: 0,
    availableForSale: false,
    selectedOptions: [{ name: "Size", value: "M" }],
  },
];

describe("mapShopifyProduct", () => {
  it("maps a simple product, dropping the Title/Default Title option", () => {
    const warn = vi.fn();
    const p = mapShopifyProduct(SIMPLE_MUG, [MUG_VARIANT], "GEL", warn)!;
    expect(p.externalId).toBe("10");
    expect(p.productType).toBe("simple");
    expect(p.brand).toBe("Acme");
    expect(p.category).toBe("Drinkware"); // taxonomy wins over productType
    expect(p.currency).toBe("GEL");
    expect(p.attributes).toEqual({ material: "ceramic" });
    expect(p.options).toBeUndefined();
    expect(p.variants).toHaveLength(1);
    expect(p.variants[0]).toMatchObject({
      externalId: "100",
      sku: "MUG",
      optionValues: {},
      price: "9.99",
      compareAtPrice: null,
      stockStatus: "in_stock",
      stockQty: 5,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("maps a variable product with options and per-variant selectedOptions", () => {
    const warn = vi.fn();
    const p = mapShopifyProduct(VARIABLE_TEE, TEE_VARIANTS, "USD", warn)!;
    expect(p.productType).toBe("variable");
    expect(p.options).toEqual([{ name: "Size", values: ["S", "M"] }]);
    expect(p.variants).toHaveLength(2);
    expect(p.variants[0]).toMatchObject({ optionValues: { Size: "S" }, price: "20.00", compareAtPrice: null, stockStatus: "in_stock" });
    expect(p.variants[1]).toMatchObject({ optionValues: { Size: "M" }, price: "19.99", compareAtPrice: "25.00", stockStatus: "out_of_stock" });
  });

  it("falls back to productType when there is no taxonomy category", () => {
    const p = mapShopifyProduct({ ...SIMPLE_MUG, category: null }, [MUG_VARIANT], "USD", vi.fn())!;
    expect(p.category).toBe("Mugs");
  });

  it("skips a non-ACTIVE product with a warning", () => {
    const warn = vi.fn();
    expect(mapShopifyProduct({ ...SIMPLE_MUG, status: "ARCHIVED" }, [MUG_VARIANT], "USD", warn)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ARCHIVED"));
  });

  it("skips a priceless simple product with a warning", () => {
    const warn = vi.fn();
    expect(mapShopifyProduct(SIMPLE_MUG, [{ ...MUG_VARIANT, price: null }], "USD", warn)).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it("skips a variable product whose every variant is priceless", () => {
    const warn = vi.fn();
    const priceless = TEE_VARIANTS.map((v) => ({ ...v, price: "" }));
    expect(mapShopifyProduct(VARIABLE_TEE, priceless, "USD", warn)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no usable variants"));
  });
});

describe("mapVariant", () => {
  it("drops option_values for a simple default variant", () => {
    const v = mapVariant(MUG_VARIANT, true, vi.fn())!;
    expect(v.optionValues).toEqual({});
  });

  it("maps barcode, inventoryPolicy → backorderPolicy, and inventoryItem weight", () => {
    const v = mapVariant(
      {
        ...MUG_VARIANT,
        barcode: " 0123456 ",
        inventoryPolicy: "CONTINUE",
        inventoryItem: { tracked: true, measurement: { weight: { unit: "POUNDS", value: 1 } } },
      },
      true,
      vi.fn(),
    )!;
    expect(v.barcode).toBe("0123456");
    expect(v.backorderPolicy).toBe("allow");
    expect(v.weightG).toBe(454); // 1 lb rounded
  });

  it("omits backorderPolicy/weight when Shopify reports neither", () => {
    const v = mapVariant(MUG_VARIANT, true, vi.fn())!;
    expect(v.backorderPolicy).toBeUndefined();
    expect(v.weightG).toBeUndefined();
  });
});

describe("mapInventoryPolicy", () => {
  it("maps CONTINUE→allow, DENY→deny, absent→undefined", () => {
    expect(mapInventoryPolicy("CONTINUE")).toBe("allow");
    expect(mapInventoryPolicy("DENY")).toBe("deny");
    expect(mapInventoryPolicy(undefined)).toBeUndefined();
    expect(mapInventoryPolicy(null)).toBeUndefined();
  });
});

describe("shopifyWeightToGrams", () => {
  it("converts each Shopify weight unit to integer grams", () => {
    expect(shopifyWeightToGrams(250, "GRAMS")).toBe(250);
    expect(shopifyWeightToGrams(1.5, "KILOGRAMS")).toBe(1500);
    expect(shopifyWeightToGrams(1, "POUNDS")).toBe(454);
    expect(shopifyWeightToGrams(2, "OUNCES")).toBe(57);
  });
  it("returns null for an unknown unit or a bad value (no guessing)", () => {
    expect(shopifyWeightToGrams(1, "STONES")).toBeNull();
    expect(shopifyWeightToGrams(1, undefined)).toBeNull();
    expect(shopifyWeightToGrams(-1, "GRAMS")).toBeNull();
    expect(shopifyWeightToGrams(null, "GRAMS")).toBeNull();
  });
});
