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
import {
  matchOrCreateBrand,
  matchOrCreateCategoryPath,
  matchOrCreateTags,
} from "../taxonomy";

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
  /** v1.3: PATH column — "Parent > Child", `>`-separated; auto-vivified. */
  category: columnName.optional(),
  /** v1.3: `";"`-separated tag names, matched-or-created. */
  tags: columnName.optional(),
  stock_qty: columnName.optional(),
  image_url: columnName.optional(),
  barcode: columnName.optional(),
  /** v1.3 explicit-unit columns: integer grams / millimetres, NO conversion. */
  weight_g: columnName.optional(),
  length_mm: columnName.optional(),
  width_mm: columnName.optional(),
  height_mm: columnName.optional(),
  sale_price: columnName.optional(),
  sale_starts_at: columnName.optional(),
  sale_ends_at: columnName.optional(),
  status: columnName.optional(),
  min_order_qty: columnName.optional(),
  max_order_qty: columnName.optional(),
  qty_step: columnName.optional(),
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
  tags?: number;
  stock_qty?: number;
  image_url?: number;
  barcode?: number;
  weight_g?: number;
  length_mm?: number;
  width_mm?: number;
  height_mm?: number;
  sale_price?: number;
  sale_starts_at?: number;
  sale_ends_at?: number;
  status?: number;
  min_order_qty?: number;
  max_order_qty?: number;
  qty_step?: number;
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
  const tags = resolveOptional(mapping.tags, "tags");
  if (tags !== undefined) resolved.tags = tags;
  const stockQty = resolveOptional(mapping.stock_qty, "stock_qty");
  if (stockQty !== undefined) resolved.stock_qty = stockQty;
  const imageUrl = resolveOptional(mapping.image_url, "image_url");
  if (imageUrl !== undefined) resolved.image_url = imageUrl;
  const barcode = resolveOptional(mapping.barcode, "barcode");
  if (barcode !== undefined) resolved.barcode = barcode;
  const weightG = resolveOptional(mapping.weight_g, "weight_g");
  if (weightG !== undefined) resolved.weight_g = weightG;
  const lengthMm = resolveOptional(mapping.length_mm, "length_mm");
  if (lengthMm !== undefined) resolved.length_mm = lengthMm;
  const widthMm = resolveOptional(mapping.width_mm, "width_mm");
  if (widthMm !== undefined) resolved.width_mm = widthMm;
  const heightMm = resolveOptional(mapping.height_mm, "height_mm");
  if (heightMm !== undefined) resolved.height_mm = heightMm;
  const salePrice = resolveOptional(mapping.sale_price, "sale_price");
  if (salePrice !== undefined) resolved.sale_price = salePrice;
  const saleStartsAt = resolveOptional(mapping.sale_starts_at, "sale_starts_at");
  if (saleStartsAt !== undefined) resolved.sale_starts_at = saleStartsAt;
  const saleEndsAt = resolveOptional(mapping.sale_ends_at, "sale_ends_at");
  if (saleEndsAt !== undefined) resolved.sale_ends_at = saleEndsAt;
  const status = resolveOptional(mapping.status, "status");
  if (status !== undefined) resolved.status = status;
  const minOrderQty = resolveOptional(mapping.min_order_qty, "min_order_qty");
  if (minOrderQty !== undefined) resolved.min_order_qty = minOrderQty;
  const maxOrderQty = resolveOptional(mapping.max_order_qty, "max_order_qty");
  if (maxOrderQty !== undefined) resolved.max_order_qty = maxOrderQty;
  const qtyStep = resolveOptional(mapping.qty_step, "qty_step");
  if (qtyStep !== undefined) resolved.qty_step = qtyStep;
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

/**
 * Explicit-unit integer gate for grams / millimetres / qty rules. Accepts only
 * a plain whole number (1–9 digits) — non-integer or negative cells are per-row
 * errors, NEVER silently converted (v1.3 explicit-unit contract).
 */
function parseIntCell(cell: string, label: string): number {
  if (!/^\d{1,9}$/.test(cell)) {
    throw new CoreError(
      "validation",
      `invalid ${label} ${JSON.stringify(cell)} — expected a whole number (explicit-unit contract: integer grams/millimetres, no conversion)`,
    );
  }
  return Number(cell);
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
  const imageUrl = cell(columns.image_url);
  const attributes: Record<string, string> = {};
  for (const { key, index } of columns.attributes) {
    const value = cell(index);
    if (value !== "") attributes[key] = value;
  }

  // ---- v1.3 scalar cells (validated BEFORE any match-or-create so a bad row
  // never auto-vivifies orphan categories/brands/tags). Mapped-but-empty → null
  // (clears on update); unmapped → undefined (left untouched). ----
  const intField = (index: number | undefined, label: string): number | null | undefined => {
    if (index === undefined) return undefined;
    const c = cell(index);
    return c === "" ? null : parseIntCell(c, label);
  };
  const weightG = intField(columns.weight_g, "weight_g");
  const lengthMm = intField(columns.length_mm, "length_mm");
  const widthMm = intField(columns.width_mm, "width_mm");
  const heightMm = intField(columns.height_mm, "height_mm");
  const minOrderQty = intField(columns.min_order_qty, "min_order_qty");
  const maxOrderQty = intField(columns.max_order_qty, "max_order_qty");
  const qtyStep = intField(columns.qty_step, "qty_step");

  let barcode: string | null | undefined;
  if (columns.barcode !== undefined) {
    const c = cell(columns.barcode);
    barcode = c === "" ? null : c;
  }

  let salePrice: string | null | undefined;
  if (columns.sale_price !== undefined) {
    const c = cell(columns.sale_price);
    if (c === "") salePrice = null;
    else {
      const cleaned = cleanPriceCell(c);
      if (!MONEY_REGEX.test(cleaned)) {
        throw new CoreError(
          "validation",
          `invalid sale_price ${JSON.stringify(c)} — expected a plain amount like "49.90"`,
        );
      }
      salePrice = cleaned;
    }
  }

  const dateField = (index: number | undefined, label: string): Date | null | undefined => {
    if (index === undefined) return undefined;
    const c = cell(index);
    if (c === "") return null;
    const d = new Date(c);
    if (Number.isNaN(d.getTime())) {
      throw new CoreError(
        "validation",
        `invalid ${label} ${JSON.stringify(c)} — expected an ISO-8601 timestamp`,
      );
    }
    return d;
  };
  const saleStartsAt = dateField(columns.sale_starts_at, "sale_starts_at");
  const saleEndsAt = dateField(columns.sale_ends_at, "sale_ends_at");

  let status: "draft" | "active" | "archived" | undefined;
  if (columns.status !== undefined) {
    const c = cell(columns.status);
    if (c !== "") {
      if (c !== "draft" && c !== "active" && c !== "archived") {
        throw new CoreError(
          "validation",
          `invalid status ${JSON.stringify(c)} — expected one of draft|active|archived`,
        );
      }
      status = c;
    }
  }

  // ---- match-or-create the taxonomy references (each opens its own withTenant;
  // depth-cap / conflict surface as this row's error, never a crash). ----
  let categoryIds: string[] | undefined;
  if (columns.category !== undefined) {
    const path = cell(columns.category)
      .split(">")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (path.length > 0) {
      // leaf = primary (categoryIds[0]); the products.category denorm now
      // follows the service, NOT the legacy string field.
      const { leafId } = await matchOrCreateCategoryPath(tenantId, path);
      categoryIds = [leafId];
    } else {
      categoryIds = []; // mapped-but-empty clears the link set on update.
    }
  }

  let brandId: string | null | undefined;
  if (columns.brand !== undefined) {
    const c = cell(columns.brand);
    brandId = c === "" ? null : await matchOrCreateBrand(tenantId, c);
  }

  let tagIds: string[] | undefined;
  if (columns.tags !== undefined) {
    const names = cell(columns.tags)
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    tagIds = names.length > 0 ? await matchOrCreateTags(tenantId, names) : [];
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

  const variant: Record<string, unknown> = {
    price,
    sku: sku === "" ? null : sku,
    stockQty: stockQty ?? null,
  };
  if (barcode !== undefined) variant["barcode"] = barcode;
  if (weightG !== undefined) variant["weightG"] = weightG;
  if (lengthMm !== undefined) variant["lengthMm"] = lengthMm;
  if (widthMm !== undefined) variant["widthMm"] = widthMm;
  if (heightMm !== undefined) variant["heightMm"] = heightMm;
  if (salePrice !== undefined) variant["salePrice"] = salePrice;
  if (saleStartsAt !== undefined) variant["saleStartsAt"] = saleStartsAt;
  if (saleEndsAt !== undefined) variant["saleEndsAt"] = saleEndsAt;

  if (existing === undefined) {
    await createProduct(
      tenantId,
      {
        name,
        ...(description !== "" ? { description } : {}),
        ...(imageUrl !== "" ? { imageUrl } : {}),
        ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
        ...(brandId !== undefined ? { brandId } : {}),
        ...(categoryIds !== undefined ? { categoryIds } : {}),
        ...(tagIds !== undefined ? { tagIds } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(minOrderQty !== undefined ? { minOrderQty } : {}),
        ...(maxOrderQty !== undefined ? { maxOrderQty } : {}),
        ...(qtyStep !== undefined ? { qtyStep } : {}),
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
  if (columns.image_url !== undefined) {
    patch["imageUrl"] = imageUrl === "" ? null : imageUrl;
  }
  if (columns.attributes.length > 0) patch["attributes"] = attributes;
  if (brandId !== undefined) patch["brandId"] = brandId;
  if (categoryIds !== undefined) patch["categoryIds"] = categoryIds;
  if (tagIds !== undefined) patch["tagIds"] = tagIds;
  if (status !== undefined) patch["status"] = status;
  if (minOrderQty !== undefined) patch["minOrderQty"] = minOrderQty;
  if (maxOrderQty !== undefined) patch["maxOrderQty"] = maxOrderQty;
  if (qtyStep !== undefined) patch["qtyStep"] = qtyStep;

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
