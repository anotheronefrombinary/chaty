/**
 * Orders write/read services (SPEC §11.3). Every function opens its own
 * withTenant transaction (iron rule 2) with a hand-written tenant_id predicate
 * as belt-and-suspenders (iron rule 4). Money is NEVER recomputed from a model
 * or client here: `createOrder` records ALREADY server-resolved lines/total
 * (the confirm path re-resolves + re-prices before calling this); it is the one
 * INSERT path shared by the agent tool, the admin page, and (phase 3) store
 * webhooks.
 *
 * Every state change writes an order_events row recording the acting party
 * (agent / admin user / Telegram member).
 */
import {
  orders,
  orderEvents,
  withTenant,
  type TenantTx,
} from "@chaty/db";
import { z } from "zod";
import { drizzleOperators } from "../products/operators";
import { CoreError, translateDbError } from "../products/errors";
import type { Adjustment } from "../pricing";
import { centsToMoney, moneyToCents } from "./money";
import {
  ORDER_STATUSES,
  type OrderContact,
  type OrderSource,
  type OrderStatus,
} from "./schemas";

export type OrderRecord = typeof orders.$inferSelect;
export type OrderEventRecord = typeof orderEvents.$inferSelect;

/** The jsonb item shape SPEC §11.3 pins: server-resolved, never model-supplied. */
export interface OrderItemRecord {
  variant_id: string;
  name: string;
  option_values: Record<string, string>;
  qty: number;
  unit_price: string;
}

/** Who caused a state change — recorded verbatim in the order_events payload. */
export interface OrderActor {
  /** where the change originated */
  via: "agent" | "admin" | "telegram" | "system";
  /** better-auth user id of the acting tenant_member, when a human acted */
  userId?: string | null;
  /** the member's role at action time (owner | member), for the §11.3 audit */
  role?: string | null;
}

const uuidSchema = z.uuid();
function isUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

/**
 * SPEC §11.3 status machine. `new` is the only insert state for agent orders;
 * store webhooks may seed a later state. Terminal states accept no transition.
 */
const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  new: ["confirmed", "cancelled"],
  confirmed: ["shipped", "cancelled"],
  shipped: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return from === to ? false : TRANSITIONS[from].includes(to);
}

/** Append an order_events row inside an open transaction. */
async function insertEventTx(
  tx: TenantTx,
  tenantId: string,
  orderId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await tx.insert(orderEvents).values({ tenantId, orderId, type, payload });
}

export interface CreateOrderInput {
  conversationId?: string | null;
  endUserId?: string | null;
  status?: OrderStatus;
  source?: OrderSource;
  externalId?: string | null;
  /** server-resolved lines (see OrderItemRecord) — the ONLY trusted source */
  items: OrderItemRecord[];
  /** server-recomputed POST-adjustment grand total, numeric(12,2) string */
  total: string;
  currency: string;
  contact: OrderContact;
  actor?: OrderActor;
  /** §2 applyPromotions itemization persisted VERBATIM (defaults to []). */
  adjustments?: Adjustment[];
  /** the validated UPPERCASE coupon that actually applied, else null. */
  couponCode?: string | null;
}

/**
 * Insert an order + its `created` event inside an ALREADY-open transaction. Used
 * by the confirm flow, which must consume the confirmation token and write the
 * order atomically (one transaction). Callers MUST pass server-resolved
 * items/total — this trusts its input by contract and does no pricing of its own.
 */
export async function insertOrderTx(
  tx: TenantTx,
  tenantId: string,
  input: CreateOrderInput,
): Promise<OrderRecord> {
  if (input.items.length === 0) {
    throw new CoreError("validation", "insertOrderTx: at least one line is required");
  }
  const status = input.status ?? "new";
  const source = input.source ?? "agent";
  let inserted: OrderRecord[];
  try {
    inserted = await tx
      .insert(orders)
      .values({
        tenantId,
        conversationId: input.conversationId ?? null,
        endUserId: input.endUserId ?? null,
        status,
        source,
        externalId: input.externalId ?? null,
        items: input.items,
        total: input.total,
        currency: input.currency,
        adjustments: input.adjustments ?? [],
        couponCode: input.couponCode ?? null,
        customerName: input.contact.name ?? null,
        phone: input.contact.phone ?? null,
        email: input.contact.email ?? null,
        address: input.contact.address ?? null,
        comment: input.contact.comment ?? null,
      })
      .returning();
  } catch (error) {
    translateDbError(error, "insertOrderTx");
  }
  const order = inserted[0];
  if (!order) throw new CoreError("validation", "insertOrderTx: insert returned no row");

  // §2: the sum of adjustment amounts (integer cents → money string), recorded
  // on the audit event alongside the post-adjustment total.
  let adjCents = 0;
  for (const a of input.adjustments ?? []) {
    const c = moneyToCents(a.amount);
    if (c !== null) adjCents += c;
  }

  await insertEventTx(tx, tenantId, order.id, "created", {
    via: input.actor?.via ?? source,
    by_user_id: input.actor?.userId ?? null,
    by_role: input.actor?.role ?? null,
    status,
    total: input.total,
    currency: input.currency,
    adjustment_total: centsToMoney(adjCents),
    line_count: input.items.length,
  });
  return order;
}

/**
 * Insert an order + its `created` event atomically (own transaction). The admin
 * "add order" path and phase-3 store webhooks use this; the agent confirm flow
 * uses insertOrderTx to share its consume transaction.
 */
export async function createOrder(
  tenantId: string,
  input: CreateOrderInput,
): Promise<OrderRecord> {
  return withTenant(tenantId, (tx) => insertOrderTx(tx, tenantId, input));
}

/**
 * Change an order's status through the SPEC §11.3 state machine, recording the
 * acting party. Returns null when the order does not exist for this tenant (RLS
 * makes a foreign order indistinguishable from missing → 404). Throws
 * CoreError('conflict') on an illegal transition.
 */
export async function updateOrderStatus(
  tenantId: string,
  orderId: string,
  to: OrderStatus,
  actor: OrderActor,
): Promise<OrderRecord | null> {
  if (!isUuid(orderId)) return null;
  if (!ORDER_STATUSES.includes(to)) {
    throw new CoreError("validation", `updateOrderStatus: unknown status ${JSON.stringify(to)}`);
  }
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    const existingRows = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return null;

    const from = existing.status as OrderStatus;
    if (!canTransition(from, to)) {
      throw new CoreError(
        "conflict",
        `updateOrderStatus: illegal transition ${from} → ${to}`,
      );
    }

    const updated = await tx
      .update(orders)
      .set({ status: to })
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .returning();
    const order = updated[0];
    if (!order) return null;

    await insertEventTx(tx, tenantId, orderId, "status_change", {
      from,
      to,
      via: actor.via,
      by_user_id: actor.userId ?? null,
      by_role: actor.role ?? null,
    });
    return order;
  });
}

export interface OrderWithEvents extends OrderRecord {
  events: OrderEventRecord[];
}

/** Order detail (drawer): the order + its event trail, newest-first. Null → 404. */
export async function getOrder(
  tenantId: string,
  orderId: string,
): Promise<OrderWithEvents | null> {
  if (!isUuid(orderId)) return null;
  return withTenant(tenantId, async (tx) => {
    const { and, eq, sql } = drizzleOperators(tx);
    const rows = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .limit(1);
    const order = rows[0];
    if (!order) return null;
    const events = await tx
      .select()
      .from(orderEvents)
      .where(and(eq(orderEvents.orderId, orderId), eq(orderEvents.tenantId, tenantId)))
      .orderBy(sql`${orderEvents.createdAt} desc, ${orderEvents.id} desc`);
    return { ...order, events };
  });
}

export const listOrdersQuerySchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  source: z.enum(["agent", "manual", "woocommerce", "shopify", "cscart"]).optional(),
  /** free-text over customer_name / phone / email / external_id */
  search: z.string().trim().min(1).max(200).optional(),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
});
export type ListOrdersQuery = z.input<typeof listOrdersQuerySchema>;

export interface OrderListResult {
  items: OrderRecord[];
  total: number;
  page: number;
  pageSize: number;
}

/** Admin orders table: status/source filters, search, pagination, newest-first. */
export async function listOrders(
  tenantId: string,
  rawQuery: unknown = {},
): Promise<OrderListResult> {
  const query = listOrdersQuerySchema.parse(rawQuery);
  return withTenant(tenantId, async (tx) => {
    const { and, eq, ilike, or, sql } = drizzleOperators(tx);
    const clauses = [eq(orders.tenantId, tenantId)];
    if (query.status !== undefined) clauses.push(eq(orders.status, query.status));
    if (query.source !== undefined) clauses.push(eq(orders.source, query.source));
    if (query.search !== undefined) {
      const like = `%${query.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      clauses.push(
        or(
          ilike(orders.customerName, like),
          ilike(orders.phone, like),
          ilike(orders.email, like),
          ilike(orders.externalId, like),
        )!,
      );
    }
    const where = and(...clauses);

    const countRows = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(orders)
      .where(where);
    const total = countRows[0]?.total ?? 0;

    const items = await tx
      .select()
      .from(orders)
      .where(where)
      .orderBy(sql`${orders.createdAt} desc, ${orders.id} desc`)
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize);

    return { items, total, page: query.page, pageSize: query.pageSize };
  });
}
