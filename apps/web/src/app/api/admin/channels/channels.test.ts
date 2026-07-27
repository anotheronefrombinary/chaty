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
  encryptCredential,
  isEncryptedCredential,
  upsertChannelConnection,
  type MetaGraphClient,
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

const noopGraph: MetaGraphClient = {
  exchangeCode: async () => ({ accessToken: "noop" }),
  getLongLivedToken: async () => ({ accessToken: "noop" }),
  listManagedPages: async () => [],
  getPageInstagram: async () => null,
  subscribePageApp: async () => {},
  unsubscribePageApp: async () => {},
  waRegisterPhone: async () => {},
  subscribeWabaApp: async () => {},
  unsubscribeWabaApp: async () => {},
};

describe("disconnect — Meta-family unsubscribes from Graph first (SP1, C10)", () => {
  it("unsubscribes messenger via its own external_ref as the page id", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "700100",
      credentials: { pageId: "700100", pageAccessToken: "PAGE_TOKEN_ABC" },
      expiresAt: null,
      metadata: { pageName: "Test Page" },
      status: "active",
    });
    const calls: Array<{ pageId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pageId, token) => {
        calls.push({ pageId, token });
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(calls).toEqual([{ pageId: "700100", token: "PAGE_TOKEN_ABC" }]);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === id)?.status).toBe("disabled");
  });

  it("unsubscribes instagram via metadata.pageId, not its own ig external_ref, reading credentials.pageAccessToken (C3, not a generic token field)", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "17841400000000999",
      credentials: { pageId: "700200", pageAccessToken: "PAGE_TOKEN_XYZ", igId: "17841400000000999" },
      expiresAt: null,
      metadata: { pageId: "700200" },
      status: "active",
    });
    const calls: Array<{ pageId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pageId, token) => {
        calls.push({ pageId, token });
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(calls).toEqual([{ pageId: "700200", token: "PAGE_TOKEN_XYZ" }]);
  });

  it("unsubscribes whatsapp via metadata.wabaId, reading credentials.accessToken (C3)", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "whatsapp",
      externalRef: "10987654399",
      credentials: { accessToken: "WA_TOKEN_1", phoneNumberId: "10987654399" },
      expiresAt: null,
      metadata: { wabaId: "999888777" },
      status: "active",
    });
    const calls: Array<{ wabaId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribeWabaApp: async (wabaId, token) => {
        calls.push({ wabaId, token });
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(calls).toEqual([{ wabaId: "999888777", token: "WA_TOKEN_1" }]);
  });

  it("a Graph unsubscribe failure does not block disable (best-effort, C10) — still sets status='disabled'", async () => {
    const id = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: "700300",
      credentials: { pageId: "700300", pageAccessToken: "PAGE_TOKEN_FAIL" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        throw new Error("Graph 500");
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === id)?.status).toBe("disabled");
  });

  it("a row whose credentials never carried a Meta access token disables without touching the Graph client", async () => {
    // Simulates a malformed/never-fully-connected row (not the legacy
    // manual-paste path, which per C3 already writes the SAME pageId/
    // pageAccessToken shape and so IS correctly unsubscribed by the fix
    // below — see connectChannel/decryptToken in _lib.ts). Seeded directly
    // (bypassing upsertChannelConnection's credential validation) since no
    // real write path in this codebase produces this shape.
    // NOTE (external_ref "9099" not "9001"): the pre-existing describe("disconnect")
    // test above already claims (tenantId, "messenger", "9001") via
    // channel_connections_ref_idx, a unique index that is NOT status-scoped
    // (WHERE external_ref IS NOT NULL only) — reusing "9001" here 23505s.
    const id = await withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .insert(channelConnections)
        .values({
          tenantId,
          platform: "messenger",
          credentials: encryptCredential({ pageId: "9099" }), // no pageAccessToken
          externalRef: "9099",
          status: "active",
        })
        .returning({ id: channelConnections.id });
      return row!.id;
    });
    let called = false;
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        called = true;
      },
    };

    expect(await disconnectChannel(tenantId, id, { graph })).toBe(true);
    expect(called).toBe(false);
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === id)?.status).toBe("disabled");
  });

  it("a legacy manual-paste dormant row shares the SAME C3 credential shape, so disconnect unsubscribes it too", async () => {
    const res = await connectChannel(tenantId, {
      platform: "messenger",
      pageId: "9002",
      pageAccessToken: "EAAmessengerTokenDormant",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const calls: Array<{ pageId: string; token: string }> = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pageId, token) => {
        calls.push({ pageId, token });
      },
    };

    expect(await disconnectChannel(tenantId, res.connection.id, { graph })).toBe(true);
    expect(calls).toEqual([{ pageId: "9002", token: "EAAmessengerTokenDormant" }]);
  });
});

describe("disconnect — sibling-safe unsubscribe (SP1 whole-branch review item 2)", () => {
  it("disconnecting messenger while a live instagram sibling remains on the SAME Page skips the Graph unsubscribe, but the messenger row still ends disabled", async () => {
    const pageId = "800100";
    const messengerId = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: pageId,
      credentials: { pageId, pageAccessToken: "PAGE_TOKEN_SIB_A" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });
    await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "17841400000000801",
      credentials: { pageId, pageAccessToken: "PAGE_TOKEN_SIB_A", igId: "17841400000000801" },
      expiresAt: null,
      metadata: { pageId },
      status: "active",
    });
    let called = false;
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        called = true;
      },
    };

    expect(await disconnectChannel(tenantId, messengerId, { graph })).toBe(true);
    expect(called).toBe(false); // the ig sibling still needs the Page subscription
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === messengerId)?.status).toBe("disabled"); // C10 — always ends disabled
    expect(active.find((c) => c.platform === "instagram" && c.externalRef === "17841400000000801")?.status).toBe(
      "active",
    );
  });

  it("disconnecting instagram while a live messenger sibling remains on the SAME Page skips the Graph unsubscribe, but the instagram row still ends disabled", async () => {
    const pageId = "800200";
    await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: pageId,
      credentials: { pageId, pageAccessToken: "PAGE_TOKEN_SIB_B" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });
    const igId = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "17841400000000802",
      credentials: { pageId, pageAccessToken: "PAGE_TOKEN_SIB_B", igId: "17841400000000802" },
      expiresAt: null,
      metadata: { pageId },
      status: "active",
    });
    let called = false;
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async () => {
        called = true;
      },
    };

    expect(await disconnectChannel(tenantId, igId, { graph })).toBe(true);
    expect(called).toBe(false); // the messenger sibling still needs the Page subscription
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === igId)?.status).toBe("disabled"); // C10 — always ends disabled
    expect(active.find((c) => c.platform === "messenger" && c.externalRef === pageId)?.status).toBe("active");
  });

  it("disconnecting the LAST live row on a Page still unsubscribes (no live sibling left)", async () => {
    const pageId = "800300";
    const messengerId = await upsertChannelConnection(tenantId, {
      platform: "messenger",
      externalRef: pageId,
      credentials: { pageId, pageAccessToken: "PAGE_TOKEN_SIB_C" },
      expiresAt: null,
      metadata: {},
      status: "active",
    });
    const igId = await upsertChannelConnection(tenantId, {
      platform: "instagram",
      externalRef: "17841400000000803",
      credentials: { pageId, pageAccessToken: "PAGE_TOKEN_SIB_C", igId: "17841400000000803" },
      expiresAt: null,
      metadata: { pageId },
      status: "active",
    });
    const calls: string[] = [];
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribePageApp: async (pId) => {
        calls.push(pId);
      },
    };

    // First disconnect (messenger): the ig sibling is still live → skipped.
    expect(await disconnectChannel(tenantId, messengerId, { graph })).toBe(true);
    expect(calls).toEqual([]);
    // Second disconnect (instagram, the last live row on the Page) → unsubscribes for real.
    expect(await disconnectChannel(tenantId, igId, { graph })).toBe(true);
    expect(calls).toEqual([pageId]);
  });
});

describe("disconnect — whatsapp with no metadata.wabaId skips the unsubscribe, never falls back to phoneNumberId (SP1 whole-branch review item 7a)", () => {
  it("a legacy manual-paste whatsapp row (metadata: {}) disables without calling unsubscribeWabaApp", async () => {
    const res = await connectChannel(tenantId, {
      platform: "whatsapp",
      accessToken: "EAAlegacyWhatsAppToken",
      phoneNumberId: "10987654888",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    let called = false;
    const graph: MetaGraphClient = {
      ...noopGraph,
      unsubscribeWabaApp: async () => {
        called = true;
      },
    };

    expect(await disconnectChannel(tenantId, res.connection.id, { graph })).toBe(true);
    expect(called).toBe(false); // no metadata.wabaId → nothing to unsubscribe, NOT a fallback to phoneNumberId
    const active = await listChannelConnections(tenantId);
    expect(active.find((c) => c.id === res.connection.id)?.status).toBe("disabled");
  });
});
