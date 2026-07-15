/**
 * Pure option/matrix logic for the Variants card. Lifted from the retired
 * product-form-dialog; the row shape now carries sale/barcode/tiers/image.
 */
import type { ProductOption } from "@/lib/products";
import type { EditorVariantRow } from "./form-model";

export const MAX_VARIANTS = 100;
export const MAX_OPTIONS = 3;

export function splitValues(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(",")) {
    const value = piece.trim();
    if (value && !seen.has(value.toLowerCase())) {
      seen.add(value.toLowerCase());
      out.push(value);
    }
  }
  return out;
}

export function parseOptions(
  options: Array<{ name: string; values: string }>,
): ProductOption[] {
  return options
    .map((option) => ({ name: option.name.trim(), values: splitValues(option.values) }))
    .filter((option) => option.name !== "" && option.values.length > 0);
}

/** Case-insensitive combo signature — the service normalizes to lowercase. */
export function comboKey(optionValues: Record<string, string>): string {
  return Object.entries(optionValues)
    .map(([name, value]) => [name.trim().toLowerCase(), value.trim().toLowerCase()])
    .sort(([a], [b]) => (a as string).localeCompare(b as string))
    .map(([name, value]) => `${name}=${value}`)
    .join("|");
}

/** Cartesian product of option values, capped at MAX_VARIANTS combinations. */
export function buildCombos(options: ProductOption[]): Record<string, string>[] {
  if (options.length === 0) return [];
  let combos: Record<string, string>[] = [{}];
  for (const option of options) {
    const next: Record<string, string>[] = [];
    for (const combo of combos) {
      for (const value of option.values) {
        if (next.length >= MAX_VARIANTS) break;
        next.push({ ...combo, [option.name]: value });
      }
    }
    combos = next;
  }
  return combos.slice(0, MAX_VARIANTS);
}

export function blankVariantRow(
  combo: Record<string, string>,
): EditorVariantRow {
  return {
    comboKey: comboKey(combo),
    optionValues: combo,
    price: "",
    salePrice: "",
    saleStartsAt: "",
    saleEndsAt: "",
    sku: "",
    barcode: "",
    stockQty: "",
    imageUrl: "",
    tiers: [],
  };
}

/** Regenerate the matrix, preserving typed data + row ids for surviving combos. */
export function syncVariantRows(
  current: EditorVariantRow[],
  combos: Record<string, string>[],
): EditorVariantRow[] {
  const existing = new Map(current.map((row) => [row.comboKey, row]));
  return combos.map((combo) => {
    const key = comboKey(combo);
    const kept = existing.get(key);
    return kept
      ? { ...kept, optionValues: combo, comboKey: key }
      : blankVariantRow(combo);
  });
}
