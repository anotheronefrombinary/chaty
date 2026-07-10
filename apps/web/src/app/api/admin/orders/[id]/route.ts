/**
 * GET  /api/admin/orders/:id — one order's full detail (items, contact,
 *      address, event timeline) — SPEC §11.3 / §15.2.
 * PATCH /api/admin/orders/:id — change the order status. Writes the acting
 *      member into an `order_events` row (§11.3) and fires the Telegram/Sheets
 *      sync via the notification layer (best-effort, credential-gated).
 *
 * Cross-tenant / unknown ids answer 404 uniformly — RLS makes a foreign row read
 * as nonexistent under the caller's GUC (SPEC §3 item 4). Both roles the v1
 * matrix allows (owner + member, §12) may change status, so no extra role gate.
 */
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { resolveOrderSync } from "@/lib/orders/sync";
import {
  getOrder,
  getOrderConnections,
  isOrderStatus,
  ORDER_STATUSES,
  updateOrderStatus,
  type OrderDetail,
} from "../_lib";
import { orderNotFound, withRouteErrors } from "../http";

const uuidSchema = z.uuid();

const patchSchema = z.strictObject({
  status: z.enum(ORDER_STATUSES),
});

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** Admin base URL for the §14.4/§11.3 deep links (mirrors chat/notify). */
function adminBaseUrl(env = process.env): string {
  const raw =
    env.ADMIN_BASE_URL ?? env.BETTER_AUTH_URL ?? "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}

export async function GET(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    // Validate the id shape BEFORE querying — a non-uuid errors in PG.
    if (!uuidSchema.safeParse(id).success) return orderNotFound();

    const order = await getOrder(tenant.id, id);
    if (!order) return orderNotFound();
    return NextResponse.json(order satisfies OrderDetail);
  });
}

export async function PATCH(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { user, tenant, role } = await requireTenant();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) return orderNotFound();

    const raw: unknown = await request.json().catch(() => null);
    const { status } = patchSchema.parse(raw);
    if (!isOrderStatus(status)) return orderNotFound(); // defensive; enum already guards

    const result = await updateOrderStatus(tenant.id, id, status, {
      userId: user.id,
      role,
    });
    if (!result) return orderNotFound();

    // Fire the Telegram/Sheets sync only on a real transition (§11.3). The
    // order_events row is already durable; delivery is best-effort and must
    // never fail the response.
    if (result.changed) {
      try {
        const connections = await getOrderConnections(tenant.id);
        await resolveOrderSync().statusChanged({
          tenantId: tenant.id,
          orderId: id,
          fromStatus: result.previousStatus,
          toStatus: status,
          total: result.order.total,
          currency: result.order.currency,
          deepLink: `${adminBaseUrl()}/orders?id=${id}`,
          byUserId: user.id,
          byRole: role,
          connections,
        });
      } catch {
        /* best-effort fan-out — never break the status change */
      }
    }

    return NextResponse.json(result.order satisfies OrderDetail);
  });
}
