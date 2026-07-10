/**
 * POST   /api/admin/integrations/sheets — connect a Google Sheet (SPEC §11.3).
 *        Body: { spreadsheet (id or URL), sheetName?, events? }. The company
 *        shares the sheet with the service-account email (from GET
 *        /api/admin/integrations) first; we then append a row per order.
 * DELETE /api/admin/integrations/sheets — disconnect (remove all sheets routes).
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { connectSheets, disconnectSheets } from "../_lib";
import { withRouteErrors } from "../http";

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    const result = await connectSheets(tenant.id, raw);
    if ("error" in result) {
      return NextResponse.json(
        { error: "invalid_spreadsheet", message: "Couldn't read a spreadsheet id from that value." },
        { status: 400 },
      );
    }
    return NextResponse.json(result, { status: 201 });
  });
}

export async function DELETE(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const removed = await disconnectSheets(tenant.id);
    return NextResponse.json({ ok: true, removed });
  });
}
