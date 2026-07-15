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

  it("selects the range from active variants' effectivePrice when the server ships no priceRange (production shape)", () => {
    const p = product([
      variant({ id: "v1", price: "20.00", effectivePrice: "15.00", onSale: true }),
      variant({ id: "v2", price: "30.00", effectivePrice: "30.00" }),
      variant({ id: "v3", price: "5.00", effectivePrice: "5.00", active: false }),
    ]);
    p.priceRange = null;
    expect(displayPriceRange(p)).toEqual({
      min: "15.00",
      max: "30.00",
      onSale: true,
    });
  });

  it("returns the exact server string for a single-variant product (no reformatting)", () => {
    const p = product([variant({ id: "v1", effectivePrice: "1234.50" })]);
    p.priceRange = null;
    expect(displayPriceRange(p)).toEqual({
      min: "1234.50",
      max: "1234.50",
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
