/**
 * connectTelegramChannel / disconnectTelegramChannel — DB-backed (§11.1/§14.6).
 * Runs against the dev `chaty` DB with a throwaway tenant (tenants FK cascade
 * cleanup), same posture as dispatch.test.ts. The Bot API client is a FAKE
 * (recorded getMe/setWebhook/deleteWebhook), so nothing hits the network. We
 * assert: the row is written with ENCRYPTED credentials (decryptable back to the
 * pasted token + a fresh secret), external_ref = bot @username, setWebhook is
 * called with the per-connection URL + secret, reconnect is idempotent, a
 * setWebhook failure marks the row `failed`, and a bad token is rejected before
 * any write.
 */
import { randomUUID } from "node:crypto";
import { channelConnections, closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { afterAll, describe, expect, it } from "vitest";
import { decryptCredential } from "../../crypto/credential";
import { drizzleOperators } from "../../products/operators";
import { connectTelegramChannel, disconnectTelegramChannel } from "./connect";
import type { TelegramBotClient, TelegramBotClientFactory } from "./client";
import type { TelegramChannelCredentials } from "./adapter";

const db = getAppDb();
const createdTenantIds: string[] = [];
const TOKEN = "987654321:AA-connect-token-abcdefghijklmnopqrstuvwx";

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Connect Test",
      slug: `chan-connect-${suffix}`,
      publicKey: `pk_test_connect_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

interface FakeOpts {
  username?: string;
  getMeOk?: boolean;
  setWebhookOk?: boolean;
}
function fakeFactory(opts: FakeOpts = {}) {
  const calls = {
    getMe: 0,
    setWebhook: [] as Array<{ url: string; secretToken: string }>,
    deleteWebhook: 0,
    builtTokens: [] as string[],
  };
  const client: TelegramBotClient = {
    async getMe() {
      calls.getMe++;
      return opts.getMeOk === false
        ? { ok: false, error: "Unauthorized" }
        : { ok: true, id: 1, username: opts.username ?? "shopbot" };
    },
    async setWebhook(p) {
      calls.setWebhook.push({ url: p.url, secretToken: p.secretToken });
      return opts.setWebhookOk === false ? { ok: false, error: "bad webhook" } : { ok: true };
    },
    async deleteWebhook() {
      calls.deleteWebhook++;
      return { ok: true };
    },
    async sendMessage() {
      return { ok: true };
    },
    async getChat() {
      return { ok: true };
    },
    async getChatMember() {
      return { ok: true };
    },
    async createForumTopic() {
      return { ok: true };
    },
    async pinChatMessage() {
      return { ok: true };
    },
  };
  const factory: TelegramBotClientFactory = (token) => {
    calls.builtTokens.push(token);
    return client;
  };
  return { factory, calls };
}

async function readConnection(tenantId: string, connectionId: string) {
  return withTenant(tenantId, async (tx) => {
    const { eq } = drizzleOperators();
    const rows = await tx.select().from(channelConnections).where(eq(channelConnections.id, connectionId)).limit(1);
    return rows[0] ?? null;
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("connectTelegramChannel", () => {
  it("stores encrypted credentials, stamps the @username, and sets the per-connection webhook", async () => {
    const tenantId = await makeTenant();
    const { factory, calls } = fakeFactory({ username: "acme_bot" });

    const res = await connectTelegramChannel(
      { tenantId, botToken: TOKEN, baseUrl: "https://chaty.ge" },
      { clientFactory: factory },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");
    expect(res.botUsername).toBe("acme_bot");
    expect(res.webhookUrl).toBe(`https://chaty.ge/webhooks/telegram/${res.connectionId}`);

    const row = await readConnection(tenantId, res.connectionId);
    expect(row).not.toBeNull();
    expect(row!.platform).toBe("telegram");
    expect(row!.externalRef).toBe("acme_bot");
    expect(row!.status).toBe("active");

    // credentials are ciphertext at rest (not the plaintext token) …
    expect(typeof row!.credentials).toBe("string");
    expect(row!.credentials).not.toContain(TOKEN);
    // … and decrypt back to the pasted token + the secret that was set on the webhook.
    const creds = decryptCredential<TelegramChannelCredentials>(row!.credentials);
    expect(creds.botToken).toBe(TOKEN);
    expect(calls.setWebhook).toHaveLength(1);
    expect(calls.setWebhook[0]!.url).toBe(res.webhookUrl);
    expect(calls.setWebhook[0]!.secretToken).toBe(creds.secretToken);
    expect(creds.secretToken).toHaveLength(64);
  });

  it("reconnecting the same bot re-uses the row and rotates the secret", async () => {
    const tenantId = await makeTenant();
    const first = await connectTelegramChannel(
      { tenantId, botToken: TOKEN, baseUrl: "https://chaty.ge" },
      { clientFactory: fakeFactory({ username: "same_bot" }).factory },
    );
    if (!first.ok) throw new Error("expected ok");
    const rowAfterFirst = await readConnection(tenantId, first.connectionId);
    const secretBefore = decryptCredential<TelegramChannelCredentials>(rowAfterFirst!.credentials).secretToken;

    const second = await connectTelegramChannel(
      { tenantId, botToken: TOKEN, baseUrl: "https://chaty.ge" },
      { clientFactory: fakeFactory({ username: "same_bot" }).factory },
    );
    if (!second.ok) throw new Error("expected ok");
    expect(second.connectionId).toBe(first.connectionId); // one row, not two

    // exactly one channel_connection row for this tenant.
    const rows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      return tx.select().from(channelConnections).where(eq(channelConnections.tenantId, tenantId));
    });
    expect(rows).toHaveLength(1);
    // the secret was rotated on reconnect.
    const secretAfter = decryptCredential<TelegramChannelCredentials>(rows[0]!.credentials).secretToken;
    expect(secretAfter).not.toBe(secretBefore);
  });

  it("rejects a malformed token before any DB write or network call", async () => {
    const tenantId = await makeTenant();
    const { factory, calls } = fakeFactory();
    const res = await connectTelegramChannel({ tenantId, botToken: "not-a-token" }, { clientFactory: factory });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toBe("invalid_token_format");
    expect(calls.getMe).toBe(0);
    const rows = await withTenant(tenantId, async (tx) => {
      const { eq } = drizzleOperators();
      return tx.select().from(channelConnections).where(eq(channelConnections.tenantId, tenantId));
    });
    expect(rows).toHaveLength(0);
  });

  it("returns unauthorized when Telegram rejects the token (getMe fails)", async () => {
    const tenantId = await makeTenant();
    const res = await connectTelegramChannel({ tenantId, botToken: TOKEN }, { clientFactory: fakeFactory({ getMeOk: false }).factory });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toBe("unauthorized");
  });

  it("marks the connection failed when setWebhook fails", async () => {
    const tenantId = await makeTenant();
    const res = await connectTelegramChannel(
      { tenantId, botToken: TOKEN, baseUrl: "https://chaty.ge" },
      { clientFactory: fakeFactory({ username: "flaky_bot", setWebhookOk: false }).factory },
    );
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.error).toBe("set_webhook_failed");
    expect(res.connectionId).toBeDefined();
    const row = await readConnection(tenantId, res.connectionId!);
    expect(row!.status).toBe("failed");
  });
});

describe("disconnectTelegramChannel", () => {
  it("detaches the webhook and marks the connection disabled", async () => {
    const tenantId = await makeTenant();
    const { factory, calls } = fakeFactory({ username: "bye_bot" });
    const connected = await connectTelegramChannel(
      { tenantId, botToken: TOKEN, baseUrl: "https://chaty.ge" },
      { clientFactory: factory },
    );
    if (!connected.ok) throw new Error("expected ok");
    const res = await disconnectTelegramChannel(tenantId, connected.connectionId, { clientFactory: factory });
    expect(res.ok).toBe(true);
    expect(res.webhookRemoved).toBe(true);
    expect(calls.deleteWebhook).toBe(1);
    const row = await readConnection(tenantId, connected.connectionId);
    expect(row!.status).toBe("disabled");
  });
});
