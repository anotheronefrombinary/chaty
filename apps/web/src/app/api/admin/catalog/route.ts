/**
 * GET  /api/admin/catalog — list this tenant's catalog connections with sync
 *      status (SPEC §11.2 / §15.2). Credentials are NEVER returned — only a
 *      masked, secret-free hint plus status / last_sync_at / currency.
 * POST /api/admin/catalog — connect a store (discriminated by `platform`:
 *      woocommerce | shopify | cscart). Credentials stored ENCRYPTED. ONE store
 *      per platform (a reconnect updates the single row in place).
 *
 * Thin per CLAUDE.md: requireTenant() → withTenant service → JSON.
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { connectCatalog, listCatalogConnections } from "./_lib";
import { withRouteErrors } from "./http";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const items = await listCatalogConnections(tenant.id);
    return NextResponse.json({ items });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    const result = await connectCatalog(tenant.id, raw);
    return NextResponse.json(result, { status: 201 });
  });
}
