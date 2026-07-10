/**
 * Pure WooCommerce mapping tests (§11.2) — no HTTP, no DB. Exercises the
 * price/stock/attribute/option/variation rules against realistic fixtures.
 */
import { describe, expect, it, vi } from "vitest";
import {
  htmlToText,
  mapProductAttributes,
  mapVariation,
  mapWooPrice,
  mapWooProduct,
  mapWooStockStatus,
  toMoney,
} from "./map";
import type { WooProduct, WooVariation } from "./types";

describe("toMoney", () => {
  it("accepts canonical money strings and coerces the rest", () => {
    expect(toMoney("9.99")).toBe("9.99");
    expect(toMoney("20")).toBe("20");
    expect(toMoney(" 4.50 ")).toBe("4.50");
    expect(toMoney("9.999")).toBe("10.00"); // >2 decimals → toFixed(2)
    expect(toMoney("")).toBeNull();
    expect(toMoney(null)).toBeNull();
    expect(toMoney(undefined)).toBeNull();
    expect(toMoney("free")).toBeNull();
    expect(toMoney("-5")).toBeNull();
  });
});

describe("mapWooPrice — regular/sale → compare_at/price", () => {
  it("puts sale in price and regular in compareAtPrice when discounted", () => {
    expect(mapWooPrice("25.00", "19.99", "19.99")).toEqual({
      price: "19.99",
      compareAtPrice: "25.00",
    });
  });
  it("no sale → regular is the price, no compare-at", () => {
    expect(mapWooPrice("25.00", "", "25.00")).toEqual({
      price: "25.00",
      compareAtPrice: null,
    });
  });
  it("sale not below regular → treated as no discount", () => {
    expect(mapWooPrice("25.00", "25.00", "25.00")).toEqual({
      price: "25.00",
      compareAtPrice: null,
    });
  });
  it("falls back to the effective price when regular is missing", () => {
    expect(mapWooPrice("", "", "12.00")).toEqual({
      price: "12.00",
      compareAtPrice: null,
    });
  });
  it("no usable price → null", () => {
    expect(mapWooPrice("", "", "")).toBeNull();
  });
});

describe("mapWooStockStatus", () => {
  it("maps Woo stock statuses; onbackorder is sellable → in_stock", () => {
    expect(mapWooStockStatus("instock")).toBe("in_stock");
    expect(mapWooStockStatus("outofstock")).toBe("out_of_stock");
    expect(mapWooStockStatus("onbackorder")).toBe("in_stock");
    expect(mapWooStockStatus("")).toBeUndefined();
    expect(mapWooStockStatus(undefined)).toBeUndefined();
  });
});

describe("htmlToText", () => {
  it("strips tags, decodes basic entities, collapses whitespace", () => {
    expect(htmlToText("<p>Hello&nbsp;<b>world</b> &amp; more</p>")).toBe(
      "Hello world & more",
    );
    expect(htmlToText("")).toBeNull();
    expect(htmlToText(null)).toBeNull();
  });
});

describe("mapProductAttributes", () => {
  it("keeps non-variation attributes + public scalar meta, drops the rest", () => {
    const product: WooProduct = {
      id: 1,
      attributes: [
        { name: "Material", variation: false, options: ["Cotton", "Linen"] },
        { name: "Size", variation: true, options: ["S", "M"] },
      ],
      meta_data: [
        { key: "care", value: "cold wash" },
        { key: "rating", value: 4.5 },
        { key: "_edit_lock", value: "internal" },
        { key: "tags", value: ["a", "b"] },
      ],
    };
    const attrs = mapProductAttributes(product);
    expect(attrs["Material"]).toBe("Cotton, Linen");
    expect(attrs["care"]).toBe("cold wash");
    expect(attrs["rating"]).toBe("4.5");
    expect("Size" in attrs).toBe(false); // variation attr → options
    expect("_edit_lock" in attrs).toBe(false); // private meta
    expect("tags" in attrs).toBe(false); // non-scalar meta
  });
});

describe("mapVariation", () => {
  it("maps attributes → optionValues, price, stock, sku, image", () => {
    const warn = vi.fn();
    const variation: WooVariation = {
      id: 101,
      sku: "TEE-M",
      attributes: [{ name: "Size", option: "M" }],
      regular_price: "25.00",
      sale_price: "19.99",
      price: "19.99",
      stock_status: "instock",
      stock_quantity: 3,
      image: { src: "https://s/tee-m.jpg" },
    };
    expect(mapVariation(variation, warn)).toEqual({
      externalId: "101",
      sku: "TEE-M",
      optionValues: { Size: "M" },
      price: "19.99",
      compareAtPrice: "25.00",
      stockStatus: "in_stock",
      stockQty: 3,
      imageUrl: "https://s/tee-m.jpg",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips a non-published variation silently", () => {
    const warn = vi.fn();
    expect(
      mapVariation({ id: 8, status: "private", attributes: [{ name: "Size", option: "L" }], regular_price: "9.99" }, warn),
    ).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips (with a warning) an all-Any variation and a priceless one", () => {
    const warn = vi.fn();
    expect(mapVariation({ id: 6, attributes: [{ name: "Size", option: "" }], regular_price: "9.99" }, warn)).toBeNull();
    expect(mapVariation({ id: 7, attributes: [{ name: "Size", option: "L" }], regular_price: "" }, warn)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("mapWooProduct", () => {
  const warn = () => {};

  it("maps a simple product to one default '{}' variant", () => {
    const product: WooProduct = {
      id: 10,
      name: "Ceramic Mug",
      type: "simple",
      description: "<p>Nice mug</p>",
      permalink: "https://s/mug",
      sku: "MUG",
      regular_price: "9.99",
      stock_status: "instock",
      stock_quantity: 5,
      categories: [{ name: "Mugs" }],
      images: [{ src: "https://s/mug.jpg", position: 0 }],
    };
    const np = mapWooProduct(product, null, "GEL", warn)!;
    expect(np.externalId).toBe("10");
    expect(np.productType).toBe("simple");
    expect(np.currency).toBe("GEL");
    expect(np.category).toBe("Mugs");
    expect(np.description).toBe("Nice mug");
    expect(np.url).toBe("https://s/mug");
    expect(np.imageUrl).toBe("https://s/mug.jpg");
    expect(np.variants).toHaveLength(1);
    expect(np.variants[0]).toMatchObject({
      optionValues: {},
      price: "9.99",
      compareAtPrice: null,
      stockStatus: "in_stock",
      stockQty: 5,
      sku: "MUG",
    });
  });

  it("maps a variable product: variation attrs → options, variations → variants", () => {
    const product: WooProduct = {
      id: 22,
      name: "Tee",
      type: "variable",
      attributes: [
        { name: "Size", variation: true, options: ["S", "M"] },
        { name: "Material", variation: false, options: ["Cotton"] },
      ],
      categories: [{ name: "Shirts" }],
    };
    const variations: WooVariation[] = [
      { id: 101, attributes: [{ name: "Size", option: "S" }], regular_price: "20.00", stock_status: "instock", stock_quantity: 4 },
      { id: 102, attributes: [{ name: "Size", option: "M" }], regular_price: "25.00", sale_price: "19.99", stock_status: "onbackorder", stock_quantity: 0 },
    ];
    const np = mapWooProduct(product, variations, "GEL", warn)!;
    expect(np.productType).toBe("variable");
    expect(np.options).toEqual([{ name: "Size", values: ["S", "M"] }]);
    expect(np.attributes).toMatchObject({ Material: "Cotton" });
    expect(np.variants).toHaveLength(2);
    expect(np.variants[0]).toMatchObject({ optionValues: { Size: "S" }, price: "20.00", compareAtPrice: null });
    expect(np.variants[1]).toMatchObject({ optionValues: { Size: "M" }, price: "19.99", compareAtPrice: "25.00", stockStatus: "in_stock" });
  });

  it("skips grouped/external/unknown types and priceless/nameless products", () => {
    const skips = vi.fn();
    expect(mapWooProduct({ id: 30, name: "Bundle", type: "grouped" }, null, null, skips)).toBeNull();
    expect(mapWooProduct({ id: 31, name: "Link", type: "external" }, null, null, skips)).toBeNull();
    expect(mapWooProduct({ id: 32, name: "Combo", type: "composite" }, null, null, skips)).toBeNull();
    expect(mapWooProduct({ id: 33, name: "  ", type: "simple", regular_price: "5.00" }, null, null, skips)).toBeNull();
    expect(mapWooProduct({ id: 34, name: "NoPrice", type: "simple", regular_price: "", sale_price: "", price: "" }, null, null, skips)).toBeNull();
    expect(mapWooProduct({ id: 35, name: "EmptyVar", type: "variable" }, [], null, skips)).toBeNull();
    expect(skips).toHaveBeenCalledTimes(6);
  });
});
