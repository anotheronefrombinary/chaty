/**
 * Admin channel-connection service tests (SPEC §11.1 / §14.6) against a live DB
 * with throwaway tenants. Proves: Telegram connect (LIVE flow, mocked Bot API)
 * stores the token ENCRYPTED and never in plaintext; WhatsApp/Meta connect stores
 * `pending_review` (dormant) with encrypted creds; the list view NEVER carries a
 * decrypted secret; connections are tenant-scoped (a foreign row is invisible and
 * a foreign disconnect is a uniform 404).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  channelConnections,
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import {
  decryptCredential,
  drizzleOperators,
  isEncryptedCredential,
  type TelegramBotClientFactory,
} from "@chaty/core";
import {
  connectChannel,
  disconnectChannel,
  listChannelConnections,
  type ConnectChannelDeps,
} from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb().insert(userTable).values({ id, name: `CH ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(userId: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({ name: `CH ${suffix}`, slug: `ch-test-${suffix}`, publicKey: `pk_test_ch_${suffix}`, settings: {} })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  await withTenant(tenantId, (tx) => tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }));
  return tenantId;
}

/** A valid-looking BotFather token: `<digits>:<35+ url-safe chars>`. */
const BOT_TOKEN = "123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456789";

function mockTelegram(username = "TestChatyBot"): ConnectChannelDeps {
  const factory: TelegramBotClientFactory = () => ({
    getMe: async () => ({ ok: true, username }),
    setWebhook: async () => ({ ok: true }),
    deleteWebhook: async () => ({ ok: true }),
    sendMessage: async () => ({ ok: true }),
    getChat: async () => ({ ok: true }),
    getChatMember: async () => ({ ok: true }),
    createForumTopic: async () => ({ ok: true }),
    pinChatMessage: async () => ({ ok: true }),
  });
  return { telegram: { clientFactory: factory } };
}

/** Read the RAW (still-encrypted) credentials column for a connection. */
async function rawCredentials(tenantId: string, connectionId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ credentials: channelConnections.credentials })
      .from(channelConnections)
      .where(and(eq(channelConnections.id, connectionId), eq(channelConnections.tenantId, tenantId)))
      .limit(1);
    return rows[0]!.credentials as unknown as string;
  });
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

describe("Telegram connect (LIVE flow, mocked Bot API)", () => {
  it("stores the bot token ENCRYPTED and never in plaintext", async () => {
    const res = await connectChannel(tenantId, { platform: "telegram", botToken: BOT_TOKEN }, mockTelegram("MyStoreBot"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.connection.platform).toBe("telegram");
    expect(res.connection.externalRef).toBe("MyStoreBot");
    expect(res.connection.status).toBe("active");
    expect(res.connection.dormant).toBe(false);

    const blob = await rawCredentials(tenantId, res.connection.id);
    expect(isEncryptedCredential(blob)).toBe(true);
    expect(blob.startsWith("v1:")).toBe(true);
    expect(blob).not.toContain(BOT_TOKEN); // the plaintext token never hits the column
    expect(decryptCredential<{ botToken: string }>(blob).botToken).toBe(BOT_TOKEN);
  });

  it("surfaces a Telegram rejection as a typed error, not a crash", async () => {
    const badFactory: TelegramBotClientFactory = () => ({
      getMe: async () => ({ ok: false, error: "Unauthorized" }),
      setWebhook: async () => ({ ok: true }),
      deleteWebhook: async () => ({ ok: true }),
      sendMessage: async () => ({ ok: true }),
      getChat: async () => ({ ok: true }),
      getChatMember: async () => ({ ok: true }),
      createForumTopic: async () => ({ ok: true }),
      pinChatMessage: async () => ({ ok: true }),
    });
    const res = await connectChannel(
      tenantId,
      { platform: "telegram", botToken: BOT_TOKEN },
      { telegram: { clientFactory: badFactory } },
    );
    expect(res).toMatchObject({ ok: false, error: "unauthorized" });
  });

  it("rejects a malformed token before any live call", async () => {
    const res = await connectChannel(tenantId, { platform: "telegram", botToken: "not-a-token" }, mockTelegram());
    expect(res).toMatchObject({ ok: false, error: "invalid_token_format" });
  });
});

describe("WhatsApp / Meta connect (DORMANT — pending Meta review)", () => {
  it("stores WhatsApp creds encrypted, marked pending_review", async () => {
    const SECRET = "EAAsecretWhatsAppToken000";
    const res = await connectChannel(tenantId, {
      platform: "whatsapp",
      accessToken: SECRET,
      phoneNumberId: "10987654321",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.connection.status).toBe("pending_review");
    expect(res.connection.dormant).toBe(true);
    expect(res.connection.externalRef).toBe("10987654321");

    const blob = await rawCredentials(tenantId, res.connection.id);
    expect(isEncryptedCredential(blob)).toBe(true);
    expect(blob).not.toContain(SECRET);
    expect(decryptCredential<{ accessToken: string }>(blob).accessToken).toBe(SECRET);
  });

  it("stores Instagram creds encrypted with the ig account as external_ref", async () => {
    const res = await connectChannel(tenantId, {
      platform: "instagram",
      pageId: "555",
      pageAccessToken: "EAApageToken111",
      igId: "17841400000000000",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.connection.externalRef).toBe("17841400000000000");
    expect(res.connection.status).toBe("pending_review");
  });
});

describe("list view never leaks a decrypted secret", () => {
  it("carries only the public handle + status — no credential field", async () => {
    const items = await listChannelConnections(tenantId);
    expect(items.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("EAAsecretWhatsAppToken000");
    expect(serialized).not.toContain(BOT_TOKEN);
    for (const it of items) {
      expect(it).not.toHaveProperty("credentials");
      expect(it).not.toHaveProperty("credentialHint");
    }
  });
});

describe("tenant isolation", () => {
  it("a channel created for one tenant is invisible to another (RLS)", async () => {
    const other = await createTenant(await createUser());
    const res = await connectChannel(tenantId, { platform: "telegram", botToken: BOT_TOKEN }, mockTelegram("IsolatedBot"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const foreign = await listChannelConnections(other);
    expect(foreign.every((c) => c.id !== res.connection.id)).toBe(true);

    // a foreign disconnect is a uniform 404 (returns false)
    expect(await disconnectChannel(other, res.connection.id, mockTelegram())).toBe(false);
  });
});

describe("disconnect", () => {
  it("disables the connection and drops it from the active list; junk id → false", async () => {
    const res = await connectChannel(tenantId, {
      platform: "messenger",
      pageId: "9001",
      pageAccessToken: "EAAmessengerToken222",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(await disconnectChannel(tenantId, res.connection.id)).toBe(true);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === res.connection.id)?.status ?? "disabled").toBe("disabled");
    expect(await disconnectChannel(tenantId, "not-a-uuid")).toBe(false);
    expect(await disconnectChannel(tenantId, crypto.randomUUID())).toBe(false);
  });
});
