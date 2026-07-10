/**
 * GET /api/admin/orders — the Orders table (SPEC §11.3 / §15.2).
 *
 * Query params:
 *   status    new | confirmed | shipped | completed | cancelled  (omit → all)
 *   search    free text — matches customer name / phone / email / external id / order id
 *   page      1-based (default 1)
 *   pageSize  1..50 (default 20)
 *
 * Returns { items, total, page, pageSize }. Thin per CLAUDE.md:
 * requireTenant() → listOrders (withTenant; RLS scopes every row to the caller's
 * tenant) → NextResponse.json.
 */
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import {
  listOrders,
  ORDER_STATUSES,
  type OrderListResponse,
} from "./_lib";
import { withRouteErrors } from "./http";

const querySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  search: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const params = querySchema.parse({
      status: request.nextUrl.searchParams.get("status") ?? undefined,
      search: request.nextUrl.searchParams.get("search") ?? undefined,
      page: request.nextUrl.searchParams.get("page") ?? undefined,
      pageSize: request.nextUrl.searchParams.get("pageSize") ?? undefined,
    });

    const body: OrderListResponse = await listOrders(tenant.id, params);
    return NextResponse.json(body);
  });
}
