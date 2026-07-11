/**
 * POST /api/admin/products/import-csv — body: { mapping, rows } (SPEC §6).
 *
 * The UI parses the uploaded file client-side with parseCsv from @chaty/csv
 * (keeps multipart out of week 1) and sends the raw records: rows[0] is the
 * header, mapping maps product fields to header column names. Rows land as
 * source='csv' via the same createProduct/updateProduct services as every
 * other write path; upsert key is (tenant_id, 'csv', external_id) with
 * external_id = sku, else the lowercased-trimmed name.
 *
 * Response: { created, updated, errors: [{ line, reason }] } — line is the
 * 1-based CSV record number (header = 1).
 */
import { countProducts, importCsvRequestSchema, importProducts } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { requireBulkWithinLimit } from "../../../../../lib/entitlements";
import { readJsonBody, withRouteErrors } from "../_lib";

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const { mapping, rows } = importCsvRequestSchema.parse(body);
    // §11.5: reject an import that would push the catalog over maxProducts. rows[0]
    // is the header, so data rows = rows.length - 1. CSV upserts (some rows update
    // existing products), so this data-row count is an UPPER BOUND on the resulting
    // size — a worst-case (fail-closed) gate that never lets the catalog exceed the
    // cap, with a clear, upgrade-hinted message.
    const incoming = Math.max(0, rows.length - 1);
    await requireBulkWithinLimit(tenant.id, "maxProducts", incoming, countProducts);
    const result = await importProducts(tenant.id, rows, mapping);
    return NextResponse.json(result);
  });
}
