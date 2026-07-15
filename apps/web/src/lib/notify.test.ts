/**
 * Fan-out wiring test for the web notification dispatch (SPEC §11.3 extension).
 *
 * Proves the ADDITIVE tenant-bot "Orders topic" delivery is wired ALONGSIDE the
 * existing platform-bot + Sheets fan-out, without disturbing it:
 *   - the agent create_order path (resolveOrderNotifier) AND the status-change
 *     path (RouteOrderSync) BOTH call notifyOrdersTopic, and
 *   - the existing platform-Telegram + Sheets notifiers still fire (observed via
 *     their credential-gated "loud no-op" structured log — TELEGRAM_BOT_TOKEN /
 *     GOOGLE_SA_JSON are empty in the test env, so the real APIs resolve to null).
 *
 * `notifyOrdersTopic` is mocked (it resolves the tenant's OWN bot + DB, covered
 * by its own DB-backed unit test) so this test stays focused on the wiring.
 * Runs against chaty_test with a throwaway tenant (cascade cleanup in afterAll).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppDb,
  notificationRoutes,
  orders,
  tenants,
  withTenant,
} from "@chaty/db";
import { notifyOrdersTopic } from "@chaty/core";

// Replace ONLY notifyOrdersTopic; every other @chaty/core export (the notifiers,
// resolveTelegramApi/resolveSheetsApi, drizzleOperators, …) stays real.
vi.mock("@chaty/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chaty/core")>();
  return { ...actual, notifyOrdersTopic: vi.fn(async () => {}) };
});

import { RouteOrderSync, resolveOrderNotifier } from "./notify";
import type { OrderConnections } from "@/app/api/admin/orders/_lib";

const createdTenantIds: string[] = [];

async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Fanout Test ${suffix}`,
      slug: `fanout-test-${suffix}`,
      publicKey: `pk_test_fanout_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

/** Link both the platform Telegram bot and Sheets for new_order, as phase-2 does. */
async function linkTelegramAndSheets(tenantId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.insert(notificationRoutes).values([
      {
        tenantId,
        event: "new_order",
        channel: "telegram",
        target: { chat_id: "-1001234567", message_thread_id: 55 },
      },
      {
        tenantId,
        event: "new_order",
        channel: "sheets",
        target: { spreadsheet_id: "sheet-abc" },
      },
    ]);
  });
}

async function seedOrder(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(orders)
      .values({
        tenantId,
        status: "new",
        total: "49.99",
        currency: "USD",
        customerName: "Nino Beridze",
        items: [{ name: "Widget", qty: 1 }],
        source: "agent",
      })
      .returning({ id: orders.id });
    return row!.id;
  });
}

const NO_CONNECTIONS: OrderConnections = {
  telegram: { linked: false, events: [] },
  sheets: { linked: false, events: [] },
  email: { linked: false, events: [] },
};

let infoSpy: ReturnType<typeof vi.spyOn>;
let logged: string[];

beforeEach(() => {
  vi.mocked(notifyOrdersTopic).mockClear();
  logged = [];
  infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  });
});

afterEach(() => {
  infoSpy.mockRestore();
});

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    await getAppDb()
      .delete(tenants)
      .where(
        // simple inArray without importing operators here
        (await import("@chaty/core")).drizzleOperators().inArray(tenants.id, createdTenantIds),
      );
  }
});

describe("new-order fan-out (agent create_order path)", () => {
  it("ALSO posts to the tenant Orders topic AND still fires the platform + sheets paths", async () => {
    const tenantId = await createTenant();
    await linkTelegramAndSheets(tenantId);
    const orderId = await seedOrder(tenantId);

    await resolveOrderNotifier().newOrder({
      tenantId,
      orderId,
      conversationId: crypto.randomUUID(),
      total: "49.99",
      currency: "USD",
    });

    // (1) the ADDITIVE tenant-bot Orders-topic delivery fired.
    const shortHandle = orderId.replace(/-/g, "").slice(0, 8);
    expect(vi.mocked(notifyOrdersTopic)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyOrdersTopic)).toHaveBeenCalledWith(
      tenantId,
      expect.objectContaining({
        kind: "new_order",
        text: expect.stringContaining(shortHandle),
      }),
    );
    // the alert text carries the order total (server-recomputed, not invented).
    const alertArg = vi.mocked(notifyOrdersTopic).mock.calls[0]![1];
    expect(alertArg.text).toContain("49.99");

    // (2) the EXISTING platform-Telegram + Sheets paths still fire (their
    // credential-gated no-op log — real APIs are null in the test env).
    expect(logged.some((l) => l.includes('"channel":"telegram"') && l.includes('"event":"new_order"'))).toBe(true);
    expect(logged.some((l) => l.includes('"channel":"sheets"'))).toBe(true);
  });

  it("renders one §2 adjustment line per discount between the Total and the deep link", async () => {
    const tenantId = await createTenant();
    await linkTelegramAndSheets(tenantId);
    const orderId = await seedOrder(tenantId);

    await resolveOrderNotifier().newOrder({
      tenantId,
      orderId,
      conversationId: crypto.randomUUID(),
      total: "45.00",
      currency: "USD",
      adjustments: [{ name: "Ten percent", amount: "5.00" }],
    });

    const text = vi.mocked(notifyOrdersTopic).mock.calls[0]![1].text;
    // post-adjustment Total is the headline; the discount is itemized below it,
    // above the deep link.
    expect(text).toContain("Total: 45.00 USD");
    expect(text).toContain("− 5.00 USD (Ten percent)");
    expect(text.indexOf("Total: 45.00 USD")).toBeLessThan(text.indexOf("− 5.00 USD (Ten percent)"));
    expect(text.indexOf("− 5.00 USD (Ten percent)")).toBeLessThan(text.indexOf(orderId));
  });
});

describe("status-change fan-out (RouteOrderSync)", () => {
  it("ALSO posts the transition to the tenant Orders topic AND still fires the platform path", async () => {
    const tenantId = await createTenant();
    await linkTelegramAndSheets(tenantId);
    const orderId = await seedOrder(tenantId);

    await new RouteOrderSync().statusChanged({
      tenantId,
      orderId,
      fromStatus: "new",
      toStatus: "shipped",
      total: "49.99",
      currency: "USD",
      deepLink: "https://admin.example/orders?id=" + orderId,
      byUserId: crypto.randomUUID(),
      byRole: "owner",
      connections: NO_CONNECTIONS,
    });

    const shortHandle = orderId.replace(/-/g, "").slice(0, 8);
    expect(vi.mocked(notifyOrdersTopic)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyOrdersTopic)).toHaveBeenCalledWith(
      tenantId,
      expect.objectContaining({
        kind: "status_change",
        text: expect.stringContaining(shortHandle),
      }),
    );
    const alertArg = vi.mocked(notifyOrdersTopic).mock.calls[0]![1];
    expect(alertArg.text).toContain("shipped");

    // the existing platform-Telegram status-change post still fired (no-op log).
    expect(logged.some((l) => l.includes('"channel":"telegram"'))).toBe(true);
  });
});
