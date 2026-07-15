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
