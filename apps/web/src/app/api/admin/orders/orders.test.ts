/**
 * Admin Orders service tests (SPEC §11.3 / §15.2) against a live DB with
 * throwaway tenants — the same posture as the platform/impersonation tests.
 *
 * Proves the tenant-isolation contract the route handlers ride on:
 *  - listOrders / getOrder only ever see the caller tenant's rows (RLS scoping);
 *  - a foreign order id reads as nonexistent (→ the route's uniform 404);
 *  - updateOrderStatus writes the §11.3 order_events audit row with the acting
 *    member, is a no-op on an unchanged status, and refuses foreign ids;
 *  - getOrderConnections reads notification_routes tenant-scoped.
 *
 * Each test provisions its own tenants and tears them down (cascade) in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAppDb,
  notificationRoutes,
  orders,
  telegramGroups,
  tenants,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  getOrder,
  getOrderConnections,
  listOrders,
  updateOrderStatus,
} from "./_lib";

const createdTenantIds: string[] = [];

async function createTenant(name = "Orders Test"): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `${name} ${suffix}`,
      slug: `orders-test-${suffix}`,
      publicKey: `pk_test_orders_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

interface SeedOrder {
  status?: string;
  total?: string;
  currency?: string;
  customerName?: string;
  phone?: string;
  email?: string;
  source?: string;
  items?: unknown;
}

async function seedOrder(tenantId: string, o: SeedOrder = {}): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(orders)
      .values({
        tenantId,
        status: o.status ?? "new",
        total: o.total ?? "49.99",
        currency: o.currency ?? "USD",
        customerName: o.customerName ?? "Nino Beridze",
        phone: o.phone ?? null,
        email: o.email ?? null,
        source: o.source ?? "agent",
        items: o.items ?? [
          {
            variant_id: crypto.randomUUID(),
            name: "Alpha Loafer",
            option_values: { Size: "42", Color: "Black" },
            qty: 1,
            unit_price: "49.99",
          },
        ],
      })
      .returning({ id: orders.id });
    return row!.id;
  });
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) {
    await db.execute(sql`delete from tenants where id = ${id}`); // cascades orders + events
  }
  await import("@chaty/db").then((m) => m.closePools());
});

describe("listOrders", () => {
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    tenantA = await createTenant("A");
    tenantB = await createTenant("B");
    await seedOrder(tenantA, { status: "new", customerName: "Ada Lovelace" });
    await seedOrder(tenantA, { status: "confirmed", customerName: "Grace Hopper" });
    await seedOrder(tenantA, { status: "shipped", customerName: "Alan Turing" });
    // Tenant B has its own order that A must never see.
    await seedOrder(tenantB, { status: "new", customerName: "Someone Else" });
  });

  it("returns only the caller tenant's orders", async () => {
    const res = await listOrders(tenantA, { page: 1, pageSize: 20 });
    expect(res.total).toBe(3);
    expect(res.items).toHaveLength(3);
    // None of tenant B's rows leak in.
    expect(res.items.every((o) => o.customerName !== "Someone Else")).toBe(true);
  });

  it("filters by status", async () => {
    const res = await listOrders(tenantA, { status: "confirmed", page: 1, pageSize: 20 });
    expect(res.total).toBe(1);
    expect(res.items[0]?.customerName).toBe("Grace Hopper");
    expect(res.items[0]?.status).toBe("confirmed");
  });

  it("searches by customer name (tenant-scoped)", async () => {
    const res = await listOrders(tenantA, { search: "turing", page: 1, pageSize: 20 });
    expect(res.total).toBe(1);
    expect(res.items[0]?.customerName).toBe("Alan Turing");
  });

  it("paginates", async () => {
    const page1 = await listOrders(tenantA, { page: 1, pageSize: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.total).toBe(3);
    const page2 = await listOrders(tenantA, { page: 2, pageSize: 2 });
    expect(page2.items).toHaveLength(1);
  });

  it("tenant B sees only its single order", async () => {
    const res = await listOrders(tenantB, { page: 1, pageSize: 20 });
    expect(res.total).toBe(1);
    expect(res.items[0]?.customerName).toBe("Someone Else");
  });
});

describe("getOrder", () => {
  let tenantA: string;
  let tenantB: string;
  let orderA: string;

  beforeAll(async () => {
    tenantA = await createTenant("GetA");
    tenantB = await createTenant("GetB");
    orderA = await seedOrder(tenantA, {
      customerName: "Katie Bouman",
      phone: "+995555123456",
      total: "120.00",
      currency: "GEL",
    });
  });

  it("returns the full detail for an owned order", async () => {
    const order = await getOrder(tenantA, orderA);
    expect(order).not.toBeNull();
    expect(order!.total).toBe("120.00");
    expect(order!.currency).toBe("GEL");
    expect(order!.customer.name).toBe("Katie Bouman");
    expect(order!.customer.phone).toBe("+995555123456");
    expect(order!.items).toHaveLength(1);
    expect(order!.items[0]?.name).toBe("Alpha Loafer");
    expect(order!.items[0]?.optionValues).toEqual({ Size: "42", Color: "Black" });
  });

  it("returns null for another tenant's order (→ uniform 404)", async () => {
    const order = await getOrder(tenantB, orderA);
    expect(order).toBeNull();
  });

  it("returns null for an unknown id", async () => {
    const order = await getOrder(tenantA, crypto.randomUUID());
    expect(order).toBeNull();
  });
});

describe("updateOrderStatus", () => {
  let tenantA: string;
  let tenantB: string;
  let orderA: string;

  beforeAll(async () => {
    tenantA = await createTenant("PatchA");
    tenantB = await createTenant("PatchB");
    orderA = await seedOrder(tenantA, { status: "new" });
  });

  const actor = { userId: "u_owner_1", role: "owner" };

  it("transitions status and records an order_events audit row", async () => {
    const result = await updateOrderStatus(tenantA, orderA, "confirmed", actor);
    expect(result).not.toBeNull();
    expect(result!.changed).toBe(true);
    expect(result!.previousStatus).toBe("new");
    expect(result!.order.status).toBe("confirmed");

    const events = result!.order.events;
    const statusEvent = events.find((e) => e.type === "status_change");
    expect(statusEvent).toBeDefined();
    expect(statusEvent!.from).toBe("new");
    expect(statusEvent!.to).toBe("confirmed");
    expect(statusEvent!.byUserId).toBe("u_owner_1");
    expect(statusEvent!.byRole).toBe("owner");
  });

  it("is a no-op (changed:false, no new event) when the status is unchanged", async () => {
    const before = await getOrder(tenantA, orderA);
    const beforeCount = before!.events.length;

    const result = await updateOrderStatus(tenantA, orderA, "confirmed", actor);
    expect(result).not.toBeNull();
    expect(result!.changed).toBe(false);
    expect(result!.order.events).toHaveLength(beforeCount);
  });

  it("refuses another tenant's order (→ uniform 404)", async () => {
    const result = await updateOrderStatus(tenantB, orderA, "shipped", actor);
    expect(result).toBeNull();

    // And tenant A's order is untouched by the foreign attempt.
    const order = await getOrder(tenantA, orderA);
    expect(order!.status).toBe("confirmed");
  });

  it("returns null for an unknown id", async () => {
    const result = await updateOrderStatus(tenantA, crypto.randomUUID(), "shipped", actor);
    expect(result).toBeNull();
  });
});

describe("getOrderConnections", () => {
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    tenantA = await createTenant("ConnA");
    tenantB = await createTenant("ConnB");
    // Tenant A links Telegram for new_order; Sheets stays unlinked.
    await withTenant(tenantA, async (tx) => {
      await tx.insert(notificationRoutes).values({
        tenantId: tenantA,
        event: "new_order",
        channel: "telegram",
        target: { chat_id: "-1001234567890" },
      });
    });
  });

  it("reports linked/unlinked channels tenant-scoped", async () => {
    const conn = await getOrderConnections(tenantA);
    expect(conn.telegram.linked).toBe(true);
    expect(conn.telegram.events).toContain("new_order");
    expect(conn.sheets.linked).toBe(false);
    expect(conn.email.linked).toBe(false);
  });

  it("does not leak another tenant's routes", async () => {
    const conn = await getOrderConnections(tenantB);
    expect(conn.telegram.linked).toBe(false);
    expect(conn.sheets.linked).toBe(false);
  });

  it("marks Telegram linked from the group-inbox Orders topic (no route)", async () => {
    // The new model: a pool group with a provisioned Orders topic means order
    // alerts post to Telegram, with no notification_routes row at all.
    const tenantC = await createTenant("ConnC");
    await withTenant(tenantC, async (tx) => {
      await tx.insert(telegramGroups).values({
        tenantId: tenantC,
        chatId: "-1009876543210",
        inPool: true,
        ordersTopicId: 42,
      });
    });
    const conn = await getOrderConnections(tenantC);
    expect(conn.telegram.linked).toBe(true);
    // events stays route-derived (empty here — nothing in notification_routes).
    expect(conn.telegram.events).toEqual([]);
  });

  it("does not mark Telegram linked for a pool group with no Orders topic yet", async () => {
    // Group is in the pool but the Orders topic hasn't been provisioned (e.g.
    // the bot lacks Manage Topics) → alerts can't land → not linked.
    const tenantD = await createTenant("ConnD");
    await withTenant(tenantD, async (tx) => {
      await tx.insert(telegramGroups).values({
        tenantId: tenantD,
        chatId: "-1005555555555",
        inPool: true,
        ordersTopicId: null,
      });
    });
    const conn = await getOrderConnections(tenantD);
    expect(conn.telegram.linked).toBe(false);
  });
});
