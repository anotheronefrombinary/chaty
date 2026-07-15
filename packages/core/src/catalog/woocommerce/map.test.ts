/**
 * Pure WooCommerce mapping tests (§11.2) — no HTTP, no DB. Exercises the
 * price/stock/attribute/option/variation rules against realistic fixtures.
 */
import { describe, expect, it, vi } from "vitest";
import { effectiveUnitPrice } from "../../pricing/effective";
import {
  htmlToText,
  mapBackorderPolicy,
  mapProductAttributes,
  mapVariation,
  mapWooPrice,
  mapWooProduct,
  mapWooStockStatus,
  toMoney,
  wooDimensionToMm,
  wooWeightToGrams,
  type WooMapContext,
} from "./map";
import type { WooCategory, WooProduct, WooVariation } from "./types";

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

describe("§3 base-price remap", () => {
  it("regular → price; ACTIVE window → salePrice + window; NO synthesized compareAt", () => {
    const r = mapWooPrice("100.00", "80.00", "80.00", {
      fromGmt: "2026-07-01T00:00:00", toGmt: "2026-07-31T23:59:59",
    });
    expect(r).toEqual({
      price: "100.00", salePrice: "80.00",
      saleStartsAt: new Date("2026-07-01T00:00:00Z"),
      saleEndsAt: new Date("2026-07-31T23:59:59Z"),
    });
  });
  it("EXPIRED date_on_sale_to ⇒ effectiveUnitPrice returns the regular price", () => {
    const r = mapWooPrice("100.00", "80.00", "100.00", { toGmt: "2020-01-01T00:00:00" })!;
    const eff = effectiveUnitPrice(
      { price: r.price, salePrice: r.salePrice, saleStartsAt: r.saleStartsAt,
        saleEndsAt: r.saleEndsAt, currency: "USD" },
      [], 1, new Date("2026-07-14T00:00:00Z"),
    );
    expect(eff!.money).toBe("100.00"); // the regular price is RESTORED
    expect(eff!.onSale).toBe(false);
  });
  it("sale ≥ regular → no salePrice; price-less rows → null", () => {
    expect(mapWooPrice("50.00", "50.00", "50.00")!.salePrice).toBeNull();
    expect(mapWooPrice("", "", "")).toBeNull();
  });
  it("regular missing → falls back to current/effective as the base price", () => {
    expect(mapWooPrice("", "", "12.00")).toEqual({
      price: "12.00", salePrice: null, saleStartsAt: null, saleEndsAt: null,
    });
  });
  it("local (non-gmt) sale dates parse in the store's own zone-less form", () => {
    const r = mapWooPrice("100.00", "80.00", "80.00", { from: "2026-07-01T00:00:00" })!;
    expect(r.saleStartsAt).toEqual(new Date("2026-07-01T00:00:00"));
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
      price: "25.00",
      salePrice: "19.99",
      saleStartsAt: null,
      saleEndsAt: null,
      compareAtPrice: null,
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
    expect(np.variants[0]).toMatchObject({ optionValues: { Size: "S" }, price: "20.00", salePrice: null, compareAtPrice: null });
    expect(np.variants[1]).toMatchObject({ optionValues: { Size: "M" }, price: "25.00", salePrice: "19.99", compareAtPrice: null, stockStatus: "in_stock" });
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

describe("unit conversion + backorders", () => {
  it("wooWeightToGrams: kg/g/lbs/oz in store units, non-numeric → null", () => {
    expect(wooWeightToGrams("1.5", "kg")).toBe(1500);
    expect(wooWeightToGrams("250", "g")).toBe(250);
    expect(wooWeightToGrams("2", "lbs")).toBe(907); // 2 × 453.59237 → 907
    expect(wooWeightToGrams("4", "oz")).toBe(113); // 4 × 28.349523125 → 113
    expect(wooWeightToGrams("x", "kg")).toBeNull();
    expect(wooWeightToGrams("", "kg")).toBeNull();
  });
  it("wooDimensionToMm: cm/m/mm/in/yd in store units, non-numeric → null", () => {
    expect(wooDimensionToMm("12.5", "cm")).toBe(125);
    expect(wooDimensionToMm("1", "m")).toBe(1000);
    expect(wooDimensionToMm("7", "mm")).toBe(7);
    expect(wooDimensionToMm("3", "in")).toBe(76); // 3 × 25.4 → 76
    expect(wooDimensionToMm(null, "cm")).toBeNull();
  });
  it("mapBackorderPolicy: yes/notify→allow, no→deny, absent→undefined", () => {
    expect(mapBackorderPolicy("yes")).toBe("allow");
    expect(mapBackorderPolicy("notify")).toBe("allow");
    expect(mapBackorderPolicy("no")).toBe("deny");
    expect(mapBackorderPolicy(undefined)).toBeUndefined();
    expect(mapBackorderPolicy("bogus")).toBeUndefined();
  });
});

describe("§3 product growth — external, grouped, enrichment", () => {
  const warn = () => {};

  it("external WITH a price → productType external + url/buttonText + priced variant", () => {
    const ext: WooProduct = {
      id: 40, name: "Affiliate", type: "external",
      regular_price: "15.00", external_url: "https://aff/x", button_text: "Buy now",
    };
    const np = mapWooProduct(ext, null, "USD", warn)!;
    expect(np.productType).toBe("external");
    expect(np.externalUrl).toBe("https://aff/x");
    expect(np.buttonText).toBe("Buy now");
    expect(np.variants[0]).toMatchObject({ price: "15.00", salePrice: null });
  });

  it("external WITHOUT a price is skipped with a warning (no 0.00 fallback)", () => {
    const skip = vi.fn();
    expect(
      mapWooProduct({ id: 41, name: "AffNoPrice", type: "external", external_url: "https://aff/y" }, null, "USD", skip),
    ).toBeNull();
    expect(skip).toHaveBeenCalledTimes(1);
  });

  it("grouped → empty variants + grouped_child relations", () => {
    const grouped: WooProduct = { id: 50, name: "Kit", type: "grouped", grouped_products: [10, 11] };
    const np = mapWooProduct(grouped, null, "USD", warn)!;
    expect(np.variants).toEqual([]);
    expect(np.relations).toEqual([
      { type: "grouped_child", externalId: "10" },
      { type: "grouped_child", externalId: "11" },
    ]);
  });

  it("maps barcode/slug/rating/tags/categories(with parent)/physical + upsell relations", () => {
    const p: WooProduct = {
      id: 60, name: "Heavy", type: "simple", regular_price: "5.00",
      weight: "1.5", dimensions: { length: "12.5", width: "10", height: "2" },
      backorders: "notify", global_unique_id: "0123456789012", slug: "heavy",
      sold_individually: true, average_rating: "4.5", rating_count: 12,
      tags: [{ id: 1, name: "New" }], categories: [{ id: 7, name: "Gear" }],
      images: [{ src: "https://s/a.jpg", alt: "a" }],
      upsell_ids: [90], cross_sell_ids: [91],
    };
    const ctx: WooMapContext = {
      weightUnit: "kg", dimensionUnit: "cm",
      categoryById: new Map<number, WooCategory>([[7, { id: 7, name: "Gear", parent: 3 }]]),
    };
    const np = mapWooProduct(p, null, "USD", warn, ctx)!;
    expect(np.variants[0]).toMatchObject({
      weightG: 1500, lengthMm: 125, widthMm: 100, heightMm: 20,
      backorderPolicy: "allow", barcode: "0123456789012",
    });
    expect(np.soldIndividually).toBe(true);
    expect(np.seo).toEqual({ slug: "heavy" });
    expect(np.rating).toEqual({ avg: 4.5, count: 12 });
    expect(np.tags).toEqual(["New"]);
    expect(np.categories).toEqual([{ name: "Gear", externalId: "7", parentExternalId: "3" }]);
    expect(np.images).toEqual([{ url: "https://s/a.jpg", position: 0, alt: "a" }]);
    expect(np.relations).toEqual([
      { type: "upsell", externalId: "90" },
      { type: "cross_sell", externalId: "91" },
    ]);
  });

  it("combines product + variation images with variantExternalId + sequential position", () => {
    const variations: WooVariation[] = [
      { id: 201, attributes: [{ name: "Size", option: "S" }], regular_price: "9.99", image: { src: "https://s/v.jpg" } },
    ];
    const prod: WooProduct = {
      id: 70, name: "V", type: "variable",
      images: [{ src: "https://s/main.jpg" }],
      attributes: [{ name: "Size", variation: true, options: ["S"] }],
    };
    const np = mapWooProduct(prod, variations, "USD", warn)!;
    expect(np.images).toEqual([
      { url: "https://s/main.jpg", position: 0 },
      { url: "https://s/v.jpg", position: 1, variantExternalId: "201" },
    ]);
  });
});
