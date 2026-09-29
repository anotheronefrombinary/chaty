/**
 * Server-side service + helpers for the admin Orders surface (SPEC §11.3 / §15.2).
 * (Not a route file — Next only routes the `route.ts` specials, so this holds the
 * tenant-scoped query logic the two route handlers stay thin over, and is the
 * unit under test in orders.test.ts.)
 *
 * CONTRACT NOTE (flagged to the integrator): the phase-2 plan calls for a
 * `@chaty/core` orders service (createOrder/listOrders/getOrder/updateOrderStatus)
 * owned by the orders-core agent. That module does not exist yet and @chaty/core
 * is frozen for this milestone, so — per the task's "code to the SPEC §11.3
 * schema, flag if the shape is unknown" fallback — the admin read/patch paths
 * here query the orders tables directly through withTenant, exactly like the
 * sibling conversations admin surface does (there is likewise no conversations
 * core service). When the core service lands, these functions should delegate to
 * it; the route handlers and the client contract do not change.
 *
 * Every read/write runs inside one withTenant transaction (iron rule 2). RLS
 * scopes each row to the caller's tenant by construction, so a foreign order id
 * is indistinguishable from a missing one — both surface as the uniform 404
 * (SPEC §3 item 4). A belt-and-suspenders `tenant_id = $` predicate rides every
 * query (iron rule 4).
 */
import { drizzleOperators } from "@chaty/core";
import {
  notificationRoutes,
  orderEvents,
  orders,
  telegramGroups,
  withTenant,
} from "@chaty/db";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Normalize a driver Date / re-hydrated ISO string to an ISO string. Null-safe. */
export function toIso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

// ---------------------------------------------------------------------------
// Statuses (SPEC §11.3: new | confirmed | shipped | completed | cancelled)
// ---------------------------------------------------------------------------

export const ORDER_STATUSES = [
  "new",
  "confirmed",
  "shipped",
  "completed",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Wire shapes (imported by the client contract, redeclared there so the browser
// bundle never chains into the pg-backed modules)
// ---------------------------------------------------------------------------

/** One resolved order line as stored in `orders.items` (server-recomputed, §11.3). */
export interface OrderLineItem {
  variantId: string | null;
  name: string;
  /** e.g. { Size: "M", Color: "Black" } — normalized from option_values. */
  optionValues: Record<string, string>;
  qty: number;
  /** numeric(12,2) string — money is never a float (§3). */
  unitPrice: string | null;
}

export interface OrderListItem {
  id: string;
  status: string;
  /** numeric(12,2) string. */
  total: string;
  currency: string;
  itemCount: number;
  customerName: string | null;
  phone: string | null;
  email: string | null;
  source: string;
  externalId: string | null;
  hasConversation: boolean;
  createdAt: string | null;
}

export interface OrderListResponse {
  items: OrderListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface OrderEventItem {
  id: string;
  type: string;
  createdAt: string | null;
  /** Populated for status_change events. */
  from: string | null;
  to: string | null;
  /** Acting member id recorded on a status change (tenant-owned audit data). */
  byUserId: string | null;
  byRole: string | null;
}

export interface OrderDetail {
  id: string;
  status: string;
  total: string;
  currency: string;
  items: OrderLineItem[];
  customer: {
    name: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    comment: string | null;
  };
  source: string;
  externalId: string | null;
  conversationId: string | null;
  endUserId: string | null;
  createdAt: string | null;
  events: OrderEventItem[];
}

/** Whether the tenant has each notification/sync channel linked (§15.2 banners). */
export interface OrderConnections {
  telegram: { linked: boolean; events: string[] };
  sheets: { linked: boolean; events: string[] };
  email: { linked: boolean; events: string[] };
}

// ---------------------------------------------------------------------------
// items jsonb normalization — defensive; the column is untyped jsonb
// ---------------------------------------------------------------------------

function asString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Normalize option_values, which the tool stores as a flat {key: value} map. */
function normalizeOptions(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = asString(value);
    if (v !== null) out[key] = v;
  }
  return out;
}

function normalizeItems(raw: unknown): OrderLineItem[] {
  if (!Array.isArray(raw)) return [];
  const out: OrderLineItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const qtyRaw = rec.qty ?? rec.quantity;
    const qty =
      typeof qtyRaw === "number" && Number.isFinite(qtyRaw)
        ? qtyRaw
        : Number.parseInt(String(qtyRaw ?? ""), 10);
    out.push({
      variantId: asString(rec.variant_id ?? rec.variantId),
      name: asString(rec.name) ?? "Item",
      optionValues: normalizeOptions(rec.option_values ?? rec.optionValues),
      qty: Number.isFinite(qty) ? qty : 1,
      unitPrice: asString(rec.unit_price ?? rec.unitPrice),
    });
  }
  return out;
}

function itemCount(raw: unknown): number {
  return Array.isArray(raw) ? raw.length : 0;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface ListOrdersParams {
  status?: OrderStatus;
  search?: string;
  page: number;
  pageSize: number;
}

interface OrderRow {
  id: string;
  status: string;
  total: string;
  currency: string;
  items: unknown;
  customer_name: string | null;
  phone: string | null;
  email: string | null;
  source: string;
  external_id: string | null;
  conversation_id: string | null;
  created_at: string | Date | null;
}

export async function listOrders(
  tenantId: string,
  params: ListOrdersParams,
): Promise<OrderListResponse> {
  const { sql } = drizzleOperators();
  const offset = (params.page - 1) * params.pageSize;

  const statusCond = params.status
    ? sql`and o.status = ${params.status}`
    : sql``;

  const searchCond =
    params.search && params.search !== ""
      ? (() => {
          const like = `%${params.search}%`;
          return sql`and (
            o.customer_name ilike ${like}
            or o.phone ilike ${like}
            or o.email ilike ${like}
            or o.external_id ilike ${like}
            or o.id::text ilike ${like}
          )`;
        })()
      : sql``;

  const whereClause = sql`where o.tenant_id = ${tenantId} ${statusCond} ${searchCond}`;

  return withTenant(tenantId, async (tx) => {
    const countRes = await tx.execute(
      sql`select count(*)::int as total from orders o ${whereClause}`,
    );
    const total = Number(
      (countRes.rows[0] as { total: number | string } | undefined)?.total ?? 0,
    );

    const rowsRes = await tx.execute(sql`
      select
        o.id, o.status, o.total, o.currency, o.items,
        o.customer_name, o.phone, o.email, o.source, o.external_id,
        o.conversation_id, o.created_at
      from orders o
      ${whereClause}
      order by o.created_at desc
      limit ${params.pageSize} offset ${offset}`);

    const rows = rowsRes.rows as unknown as OrderRow[];
    const items: OrderListItem[] = rows.map((r) => ({
      id: r.id,
      status: r.status,
      total: String(r.total),
      currency: r.currency,
      itemCount: itemCount(r.items),
      customerName: r.customer_name,
      phone: r.phone,
      email: r.email,
      source: r.source,
      externalId: r.external_id,
      hasConversation: r.conversation_id != null,
      createdAt: toIso(r.created_at),
    }));

    return { items, total, page: params.page, pageSize: params.pageSize };
  });
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

function normalizeEvents(
  rows: {
    id: number | string;
    type: string;
    payload: unknown;
    createdAt: string | Date | null;
  }[],
): OrderEventItem[] {
  return rows.map((e) => {
    const p =
      e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)
        ? (e.payload as Record<string, unknown>)
        : {};
    return {
      id: String(e.id),
      type: e.type,
      createdAt: toIso(e.createdAt),
      from: asString(p.from),
      to: asString(p.to),
      byUserId: asString(p.by_user_id ?? p.byUserId),
      byRole: asString(p.by_role ?? p.byRole),
    };
  });
}

export async function getOrder(
  tenantId: string,
  id: string,
): Promise<OrderDetail | null> {
  return withTenant(tenantId, async (tx) => {
    const order = await tx.query.orders.findFirst({
      where: (o, { and, eq }) => and(eq(o.id, id), eq(o.tenantId, tenantId)),
    });
    if (!order) return null; // missing OR foreign (RLS-invisible) → uniform 404

    const eventRows = await tx.query.orderEvents.findMany({
      columns: { id: true, type: true, payload: true, createdAt: true },
      where: (ev, { and, eq }) =>
        and(eq(ev.orderId, id), eq(ev.tenantId, tenantId)),
      orderBy: (ev, { asc }) => [asc(ev.createdAt), asc(ev.id)],
    });

    return {
      id: order.id,
      status: order.status,
      total: String(order.total),
      currency: order.currency,
      items: normalizeItems(order.items),
      customer: {
        name: order.customerName,
        phone: order.phone,
        email: order.email,
        address: order.address,
        comment: order.comment,
      },
      source: order.source,
      externalId: order.externalId,
      conversationId: order.conversationId,
      endUserId: order.endUserId,
      createdAt: toIso(order.createdAt),
      events: normalizeEvents(eventRows),
    } satisfies OrderDetail;
  });
}

// ---------------------------------------------------------------------------
// Status change (writes the order_events audit row, §11.3)
// ---------------------------------------------------------------------------

export interface StatusChangeActor {
  userId: string;
  role: string;
}

export interface UpdateOrderStatusResult {
  order: OrderDetail;
  /** false when the requested status equals the current one (no-op, no event). */
  changed: boolean;
  previousStatus: string;
}

/**
 * Transition an order to `status` inside one withTenant transaction, recording
 * the acting member in an `order_events` row (SPEC §11.3: "every status change
 * records the acting tenant_member"). Returns null when the id is missing or
 * foreign (→ uniform 404). A no-op (same status) writes no event and reports
 * changed:false so the caller skips the notify/sync fan-out.
 *
 * The order.total/currency are NEVER touched here — only the status column moves
 * (iron rule 5: the server-recomputed money set at create time is authoritative).
 */
export async function updateOrderStatus(
  tenantId: string,
  id: string,
  status: OrderStatus,
  actor: StatusChangeActor,
): Promise<UpdateOrderStatusResult | null> {
  const { and, eq } = drizzleOperators();
  const result = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.orders.findFirst({
      columns: { id: true, status: true },
      where: (o, ops) => ops.and(ops.eq(o.id, id), ops.eq(o.tenantId, tenantId)),
    });
    if (!current) return null;

    const previousStatus = current.status;
    if (previousStatus === status) return { previousStatus, changed: false };

    await tx
      .update(orders)
      .set({ status })
      .where(and(eq(orders.id, id), eq(orders.tenantId, tenantId)));

    await tx.insert(orderEvents).values({
      tenantId,
      orderId: id,
      type: "status_change",
      payload: {
        from: previousStatus,
        to: status,
        by_user_id: actor.userId,
        by_role: actor.role,
      },
    });

    return { previousStatus, changed: true };
  });

  if (result === null) return null;

  // Re-read the full detail (with the new event) for the response body. A second
  // withTenant tx is fine — the write already committed.
  const order = await getOrder(tenantId, id);
  if (!order) return null; // deleted between the two txns — treat as 404
  return { order, changed: result.changed, previousStatus: result.previousStatus };
}

// ---------------------------------------------------------------------------
// Connections (§15.2 banners — read from notification_routes)
// ---------------------------------------------------------------------------

/**
 * Which sync/notification channels the tenant has linked, derived from
 * notification_routes (SPEC §14.4). A channel is "linked" when at least one
 * route row exists for it; the covered events are surfaced so the banner can
 * say what the channel is wired for (new_order / handoff / low_credits).
 *
 * The Google Sheets connection is represented as a notification_routes row with
 * channel='sheets' (target = {spreadsheet_id, ...}); the platform Telegram bot
 * writes channel='telegram' (target = {chat_id, message_thread_id?}). Both are
 * written by the phase-2 notification-bot / sheets agents — this surface only
 * READS them for the banner, so it degrades gracefully to "not linked" until
 * those flows run.
 */
export async function getOrderConnections(
  tenantId: string,
): Promise<OrderConnections> {
  const { rows, telegramOrdersReady } = await withTenant(tenantId, async (tx) => {
    const { and, eq, isNotNull } = drizzleOperators();
    const routeRows = await tx
      .select({
        channel: notificationRoutes.channel,
        event: notificationRoutes.event,
      })
      .from(notificationRoutes)
      .where(eq(notificationRoutes.tenantId, tenantId));
    // New group-inbox model (Telegram inbox): order alerts post into the
    // tenant's OWN pinned "Orders" forum topic via notifyOrdersTopic, which is
    // independent of notification_routes. Telegram is "linked" for orders once a
    // pool group has an Orders topic provisioned — exactly notifyOrdersTopic's
    // delivery precondition. Belt-and-suspenders tenant_id predicate rides along.
    const poolRows = await tx
      .select({ id: telegramGroups.id })
      .from(telegramGroups)
      .where(
        and(
          eq(telegramGroups.tenantId, tenantId),
          eq(telegramGroups.inPool, true),
          isNotNull(telegramGroups.ordersTopicId),
        ),
      )
      .limit(1);
    return { rows: routeRows, telegramOrdersReady: poolRows.length > 0 };
  });

  const byChannel: Record<string, Set<string>> = {};
  for (const r of rows) {
    (byChannel[r.channel] ??= new Set()).add(r.event);
  }
  const pack = (channel: string) => ({
    linked: (byChannel[channel]?.size ?? 0) > 0,
    events: [...(byChannel[channel] ?? [])].sort(),
  });

  const telegram = pack("telegram");
  return {
    // Linked when EITHER the group-inbox Orders topic exists (current model) OR
    // a legacy platform-bot route is configured. `events` stays route-derived.
    telegram: {
      linked: telegram.linked || telegramOrdersReady,
      events: telegram.events,
    },
    sheets: pack("sheets"),
    email: pack("email"),
  };
}
