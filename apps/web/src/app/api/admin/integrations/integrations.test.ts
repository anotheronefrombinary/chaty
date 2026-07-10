/**
 * Admin Integrations service tests (SPEC §11.3 / §14.4) against a live DB with
 * throwaway tenants. Proves: the member-linking nonce is minted per-member and
 * carries the deep link only when the bot username is configured; route upsert
 * merges the telegram topic without dropping the chat_id; Sheets connect parses
 * the id and writes per-event routes; deletes and reads are tenant-scoped (a
 * foreign route is invisible → uniform 404).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAppDb,
  telegramLinkNonces,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  connectSheets,
  deleteNotificationRoute,
  extractSpreadsheetId,
  getIntegrationsStatus,
  listNotificationRoutes,
  mintTelegramLinkNonce,
  upsertNotificationRoute,
} from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb().insert(userTable).values({ id, name: `IN ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(userId: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `IN ${suffix}`, slug: `in-test-${suffix}`, publicKey: `pk_test_in_${suffix}`, settings: {} })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  await withTenant(tenantId, (tx) => tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }));
  return tenantId;
}

let userId: string;
let tenantId: string;
beforeAll(async () => {
  userId = await createUser();
  tenantId = await createTenant(userId);
});

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await import("@chaty/db").then((m) => m.closePools());
});

describe("extractSpreadsheetId", () => {
  it("accepts a full URL and a raw id, rejects junk", () => {
    expect(extractSpreadsheetId("https://docs.google.com/spreadsheets/d/1AbC-dEfGhIjKlMnOpQrStUvWxYz012345/edit#gid=0")).toBe(
      "1AbC-dEfGhIjKlMnOpQrStUvWxYz012345",
    );
    expect(extractSpreadsheetId("1AbC-dEfGhIjKlMnOpQrStUvWxYz012345")).toBe("1AbC-dEfGhIjKlMnOpQrStUvWxYz012345");
    expect(extractSpreadsheetId("nope")).toBeNull();
  });
});

describe("mintTelegramLinkNonce", () => {
  it("stores a single-use nonce and returns a deep link only with a bot username", async () => {
    const without = await mintTelegramLinkNonce(tenantId, userId, {});
    expect(without.deepLink).toBeNull();
    expect(without.nonce.length).toBeGreaterThan(10);

    const withBot = await mintTelegramLinkNonce(tenantId, userId, { TELEGRAM_BOT_USERNAME: "@ChatyOrdersBot" });
    expect(withBot.deepLink).toBe(`https://t.me/ChatyOrdersBot?start=${withBot.nonce}`);

    // the row is persisted, unconsumed, tenant-scoped
    const rows = await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators();
      return tx.select().from(telegramLinkNonces).where(and(eq(telegramLinkNonces.nonce, withBot.nonce), eq(telegramLinkNonces.tenantId, tenantId)));
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.consumedAt).toBeNull();
  });
});

describe("notification_routes management", () => {
  it("upserts by (event, channel) and merges the telegram topic over the chat_id", async () => {
    const created = await upsertNotificationRoute(tenantId, { event: "new_order", channel: "telegram", target: { chat_id: -100500 } });
    expect(created.target).toMatchObject({ chat_id: -100500 });

    // picking a topic must NOT drop the chat_id (merge semantics)
    const withTopic = await upsertNotificationRoute(tenantId, { event: "new_order", channel: "telegram", target: { message_thread_id: 12 } as never });
    expect(withTopic.id).toBe(created.id); // same row (unique event+channel)
    expect(withTopic.target).toMatchObject({ chat_id: -100500, message_thread_id: 12 });
  });

  it("deletes a route and reports missing/foreign as false", async () => {
    const route = await upsertNotificationRoute(tenantId, { event: "low_credits", channel: "telegram", target: { chat_id: 5 } });
    expect(await deleteNotificationRoute(tenantId, route.id)).toBe(true);
    expect(await deleteNotificationRoute(tenantId, route.id)).toBe(false); // already gone
    expect(await deleteNotificationRoute(tenantId, crypto.randomUUID())).toBe(false);
    expect(await deleteNotificationRoute(tenantId, "not-a-uuid")).toBe(false);
  });
});

describe("connectSheets", () => {
  it("parses the id and writes a route per requested event", async () => {
    const result = await connectSheets(tenantId, {
      spreadsheet: "https://docs.google.com/spreadsheets/d/1SheetXyz-AbCdEfGhIjKlMnOpQrStUv/edit",
      events: ["new_order"],
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.spreadsheetId).toBe("1SheetXyz-AbCdEfGhIjKlMnOpQrStUv");
    const status = await getIntegrationsStatus(tenantId, {});
    expect(status.sheets.routes.some((r) => r.target.spreadsheet_id === result.spreadsheetId)).toBe(true);
  });

  it("rejects an unreadable spreadsheet value", async () => {
    const result = await connectSheets(tenantId, { spreadsheet: "nope", events: ["new_order"] });
    expect(result).toMatchObject({ error: "invalid_spreadsheet" });
  });
});

describe("tenant isolation", () => {
  it("a route created for one tenant is invisible to another (RLS)", async () => {
    const otherUser = await createUser();
    const otherTenant = await createTenant(otherUser);
    await upsertNotificationRoute(tenantId, { event: "handoff", channel: "telegram", target: { chat_id: 77 } });
    const foreign = await listNotificationRoutes(otherTenant);
    expect(foreign.every((r) => r.target.chat_id !== 77)).toBe(true);
  });
});

describe("getIntegrationsStatus", () => {
  it("reflects env config flags", async () => {
    const off = await getIntegrationsStatus(tenantId, {});
    expect(off.telegram.configured).toBe(false);
    expect(off.sheets.configured).toBe(false);
    const on = await getIntegrationsStatus(tenantId, {
      TELEGRAM_BOT_TOKEN: "123:ABC",
      TELEGRAM_BOT_USERNAME: "ChatyOrdersBot",
      TELEGRAM_WEBHOOK_SECRET: "s",
      GOOGLE_SA_JSON: JSON.stringify({ client_email: "bot@x.iam.gserviceaccount.com", private_key: "k" }),
    });
    expect(on.telegram).toMatchObject({ configured: true, botUsername: "ChatyOrdersBot", webhookSecretSet: true });
    expect(on.sheets).toMatchObject({ configured: true, serviceAccountEmail: "bot@x.iam.gserviceaccount.com" });
  });
});
