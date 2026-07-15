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
  // Deviation: shipped AdminProduct requires priceRange (Plan A never emits it — null in practice).
  priceRange: null,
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
    // Gallery rows (variantId null, array order = position) + the simple variant's image row.
    // Deviation: shipped images schema has no `position` — order conveys it, server rewrites.
    expect(patch.images).toEqual([
      { url: "https://x/1.jpg", alt: "front", variantId: null },
      { url: "https://x/2.jpg", alt: null, variantId: null },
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
