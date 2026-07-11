/**
 * CSV catalog import (SPEC §6) — column-mapped rows land as source='csv'
 * simple products through the SAME createProduct/updateProduct services as
 * every other write path, so all §3 invariants (default variant, price
 * range recompute, normalization, currency stamping) hold by construction.
 *
 * Upsert key: external_id = sku when mapped and non-empty, else the
 * lowercased-trimmed product name — re-imports update via
 * products_external_idx (tenant_id, source, external_id) instead of
 * duplicating the catalog.
 */
import { products, withTenant } from "@chaty/db";
import { z } from "zod";
import { CoreError, isCoreError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { MONEY_REGEX } from "../products/schemas";
import { createProduct, updateProduct } from "../products/service";
import { refreshTenantToolDescBestEffort } from "../products/tool-desc";

export const MAX_IMPORT_ROWS = 5000;

const columnName = z.string().trim().min(1).max(200);

/**
 * Maps product fields to CSV column headers (values are header names from
 * the file's first row, matched exactly first, then case-insensitively).
 * `attributes` maps attribute keys to columns; keys/values are normalized
 * per §11.2 by the product service.
 */
export const productCsvMappingSchema = z.strictObject({
  name: columnName,
  price: columnName,
  sku: columnName.optional(),
  description: columnName.optional(),
  brand: columnName.optional(),
  category: columnName.optional(),
  stock_qty: columnName.optional(),
  image_url: columnName.optional(),
  attributes: z
    .record(z.string().trim().min(1).max(100), columnName)
    .optional(),
});

export type ProductCsvMapping = z.input<typeof productCsvMappingSchema>;

/** Raw parsed CSV: first row is the header, the rest are data rows. */
export const importRowsSchema = z
  .array(z.array(z.string().max(10_000)).max(500))
  .min(2, "need a header row and at least one data row")
  .max(MAX_IMPORT_ROWS + 1, `at most ${MAX_IMPORT_ROWS} data rows per import`);

/** POST /api/admin/products/import-csv body. */
export const importCsvRequestSchema = z.strictObject({
  mapping: productCsvMappingSchema,
  rows: importRowsSchema,
});

export interface ImportRowError {
  /** 1-based CSV record number (the header is record 1). */
  line: number;
  reason: string;
}

export interface ImportProductsResult {
  created: number;
  updated: number;
  errors: ImportRowError[];
}

interface ResolvedColumns {
  name: number;
  price: number;
  sku?: number;
  description?: number;
  brand?: number;
  category?: number;
  stock_qty?: number;
  image_url?: number;
  attributes: { key: string; index: number }[];
}

function resolveColumns(
  header: readonly string[],
  mapping: z.output<typeof productCsvMappingSchema>,
): ResolvedColumns {
  const exact = new Map<string, number>();
  const folded = new Map<string, number>();
  for (const [index, cell] of header.entries()) {
    const raw = cell.trim();
    if (raw === "") continue;
    if (!exact.has(raw)) exact.set(raw, index);
    const fold = raw.toLowerCase();
    if (!folded.has(fold)) folded.set(fold, index);
  }
  const find = (column: string): number | undefined =>
    exact.get(column) ?? folded.get(column.toLowerCase());

  const missing: string[] = [];
  const resolveRequired = (field: "name" | "price"): number => {
    const index = find(mapping[field]);
    if (index === undefined) {
      missing.push(`${field} → ${JSON.stringify(mapping[field])}`);
      return -1;
    }
    return index;
  };
  const resolveOptional = (column: string | undefined, label: string): number | undefined => {
    if (column === undefined) return undefined;
    const index = find(column);
    if (index === undefined) missing.push(`${label} → ${JSON.stringify(column)}`);
    return index;
  };

  const resolved: ResolvedColumns = {
    name: resolveRequired("name"),
    price: resolveRequired("price"),
    attributes: [],
  };
  const sku = resolveOptional(mapping.sku, "sku");
  if (sku !== undefined) resolved.sku = sku;
  const description = resolveOptional(mapping.description, "description");
  if (description !== undefined) resolved.description = description;
  const brand = resolveOptional(mapping.brand, "brand");
  if (brand !== undefined) resolved.brand = brand;
  const category = resolveOptional(mapping.category, "category");
  if (category !== undefined) resolved.category = category;
  const stockQty = resolveOptional(mapping.stock_qty, "stock_qty");
  if (stockQty !== undefined) resolved.stock_qty = stockQty;
  const imageUrl = resolveOptional(mapping.image_url, "image_url");
  if (imageUrl !== undefined) resolved.image_url = imageUrl;
  for (const [key, column] of Object.entries(mapping.attributes ?? {})) {
    const index = find(column);
    if (index === undefined) {
      missing.push(`attributes.${key} → ${JSON.stringify(column)}`);
    } else {
      resolved.attributes.push({ key, index });
    }
  }

  if (missing.length > 0) {
    throw new CoreError(
      "validation",
      `mapped columns not found in the CSV header: ${missing.join(", ")}`,
    );
  }
  return resolved;
}

/**
 * "1,299.00" (thousands separators) → "1299.00". A European decimal comma
 * ("12,50") does NOT match the thousands pattern and is left untouched, so it
 * fails money validation loudly instead of silently becoming 1250.
 */
function cleanPriceCell(cell: string): string {
  const trimmed = cell.trim();
  return /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(trimmed)
    ? trimmed.replace(/,/g, "")
    : trimmed;
}

function reasonFromError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join(".")}: ${issue.message}`
          : issue.message,
      )
      .join("; ");
  }
  if (isCoreError(error)) return error.message;
  if (error instanceof Error) return error.message;
  return "unexpected error";
}

async function importRow(
  tenantId: string,
  row: readonly string[],
  columns: ResolvedColumns,
): Promise<"created" | "updated"> {
  const cell = (index: number | undefined): string =>
    index === undefined ? "" : (row[index] ?? "").trim();

  const name = cell(columns.name);
  if (name === "") throw new CoreError("validation", "missing product name");

  const rawPrice = cell(columns.price);
  if (rawPrice === "") throw new CoreError("validation", "missing price");
  const price = cleanPriceCell(rawPrice);
  if (!MONEY_REGEX.test(price)) {
    throw new CoreError(
      "validation",
      `invalid price ${JSON.stringify(rawPrice)} — expected a plain amount like "49.90"`,
    );
  }

  let stockQty: number | undefined;
  const qtyCell = cell(columns.stock_qty);
  if (columns.stock_qty !== undefined && qtyCell !== "") {
    if (!/^\d{1,9}$/.test(qtyCell)) {
      throw new CoreError(
        "validation",
        `invalid stock_qty ${JSON.stringify(qtyCell)} — expected a whole number`,
      );
    }
    stockQty = Number(qtyCell);
  }

  const sku = cell(columns.sku);
  const description = cell(columns.description);
  const brand = cell(columns.brand);
  const category = cell(columns.category);
  const imageUrl = cell(columns.image_url);
  const attributes: Record<string, string> = {};
  for (const { key, index } of columns.attributes) {
    const value = cell(index);
    if (value !== "") attributes[key] = value;
  }

  // §6: external_id = sku (else normalized name) so re-imports upsert via
  // products_external_idx instead of duplicating the catalog.
  const externalId = sku !== "" ? sku : name.toLowerCase();

  const existing = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    const rows = await tx
      .select({ id: products.id })
      .from(products)
      .where(
        and(
          eq(products.tenantId, tenantId),
          eq(products.source, "csv"),
          eq(products.externalId, externalId),
        ),
      )
      .limit(1);
    return rows[0];
  });

  const variant = {
    price,
    sku: sku === "" ? null : sku,
    stockQty: stockQty ?? null,
  };

  if (existing === undefined) {
    await createProduct(
      tenantId,
      {
        name,
        ...(description !== "" ? { description } : {}),
        ...(brand !== "" ? { brand } : {}),
        ...(category !== "" ? { category } : {}),
        ...(imageUrl !== "" ? { imageUrl } : {}),
        ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
        source: "csv",
        externalId,
        variants: [variant],
      },
      // Bulk import: recompute the §4 TENANT_TOOL_DESC cache ONCE at the end of
      // importProducts, not once per row.
      { refreshToolDesc: false },
    );
    return "created";
  }

  // Mapped-but-empty columns clear the field (the file is authoritative);
  // unmapped columns are left untouched.
  const patch: Record<string, unknown> = { name, variants: [variant] };
  if (columns.description !== undefined) {
    patch["description"] = description === "" ? null : description;
  }
  if (columns.brand !== undefined) patch["brand"] = brand === "" ? null : brand;
  if (columns.category !== undefined) {
    patch["category"] = category === "" ? null : category;
  }
  if (columns.image_url !== undefined) {
    patch["imageUrl"] = imageUrl === "" ? null : imageUrl;
  }
  if (columns.attributes.length > 0) patch["attributes"] = attributes;

  const updated = await updateProduct(tenantId, existing.id, patch, {
    refreshToolDesc: false,
  });
  if (updated === null) {
    throw new CoreError(
      "conflict",
      "product disappeared between upsert lookup and update — retry the import",
    );
  }
  return "updated";
}

/**
 * Import column-mapped CSV rows for a tenant. `rows` is the raw parseCsv
 * output (header first). Each data row is processed independently — one bad
 * row never aborts the batch; failures come back as {line, reason} with the
 * 1-based CSV record number (header = 1, first data row = 2).
 */
export async function importProducts(
  tenantId: string,
  rows: unknown,
  mapping: unknown,
): Promise<ImportProductsResult> {
  const parsedMapping = productCsvMappingSchema.parse(mapping);
  const parsedRows = importRowsSchema.parse(rows);
  const header = parsedRows[0] as string[];
  const columns = resolveColumns(header, parsedMapping);

  let created = 0;
  let updated = 0;
  const errors: ImportRowError[] = [];
  for (let i = 1; i < parsedRows.length; i++) {
    const row = parsedRows[i] as string[];
    try {
      const outcome = await importRow(tenantId, row, columns);
      if (outcome === "created") created += 1;
      else updated += 1;
    } catch (error) {
      errors.push({ line: i + 1, reason: reasonFromError(error) });
    }
  }
  // §4 sync-time cache: the per-row writes ran with refreshToolDesc=false, so
  // recompute the TENANT_TOOL_DESC line ONCE for the whole import (not per row).
  if (created > 0 || updated > 0) {
    await refreshTenantToolDescBestEffort(tenantId);
  }
  return { created, updated, errors };
}
