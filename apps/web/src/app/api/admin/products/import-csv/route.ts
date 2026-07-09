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
import { importCsvRequestSchema, importProducts } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "../../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../_lib";

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const { mapping, rows } = importCsvRequestSchema.parse(body);
    const result = await importProducts(tenant.id, rows, mapping);
    return NextResponse.json(result);
  });
}
