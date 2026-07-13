/**
 * TelegramChannelAdapter unit tests (§11.1) — pure, no DB, no network. The Bot
 * API client is a FAKE injected via clientFactory; we assert the three adapter
 * responsibilities: secret_token verification, Update→normalized parsing, and
 * sendMessage delivery through the per-connection (decrypted) token.
 */
import { describe, expect, it } from "vitest";
import { TelegramChannelAdapter, TELEGRAM_SECRET_HEADER } from "./adapter";
import type { TelegramBotClient, TelegramBotClientFactory } from "./client";
import type { ChannelConnection, ChannelWebhookRequest } from "../types";

const SECRET = "s".repeat(64);
const TOKEN = "123456789:AA-fake-token-value-abcdefghijklmnop";

function connection(overrides: Partial<ChannelConnection["credentials"]> = {}): ChannelConnection {
  return {
    id: "conn-1",
    tenantId: "tenant-1",
    platform: "telegram",
    externalRef: "shopbot",
    status: "active",
    credentials: { botToken: TOKEN, secretToken: SECRET, ...overrides },
  };
}

function webhookReq(conn: ChannelConnection, header: string | null, method = "POST"): ChannelWebhookRequest {
  return {
    method,
    headers: { [TELEGRAM_SECRET_HEADER]: header },
    rawBody: "{}",
    query: {},
    connection: conn,
  };
}

/** A recording fake Bot API client + a factory that captures the token it was built with. */
function fakeClient(sendResult: { ok: boolean; messageId?: number; error?: string } = { ok: true, messageId: 42 }) {
  const sends: Array<{ chatId: number | string; text: string }> = [];
  const built: string[] = [];
  const client: TelegramBotClient = {
    async getMe() {
      return { ok: true, id: 1, username: "shopbot" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage(chatId, text) {
      sends.push({ chatId, text });
      return sendResult;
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
    built.push(token);
    return client;
  };
  return { factory, sends, built };
}

describe("TelegramChannelAdapter.verifyWebhook", () => {
  const adapter = new TelegramChannelAdapter();

  it("accepts a matching secret_token header", () => {
    expect(adapter.verifyWebhook(webhookReq(connection(), SECRET))).toEqual({ ok: true });
  });

  it("rejects a mismatched secret_token", () => {
    const v = adapter.verifyWebhook(webhookReq(connection(), "wrong-secret"));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("bad_secret");
  });

  it("rejects a missing header", () => {
    const v = adapter.verifyWebhook(webhookReq(connection(), null));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("bad_secret");
  });

  it("rejects when the connection has no stored secret", () => {
    const conn = connection();
    delete (conn.credentials as Record<string, unknown>).secretToken;
    const v = adapter.verifyWebhook(webhookReq(conn, SECRET));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("no_secret_configured");
  });

  it("rejects a non-POST delivery", () => {
    const v = adapter.verifyWebhook(webhookReq(connection(), SECRET, "GET"));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("method_not_allowed");
  });
});

describe("TelegramChannelAdapter.parseInbound", () => {
  const adapter = new TelegramChannelAdapter();

  it("normalizes a plain text message", () => {
    const out = adapter.parseInbound({
      update_id: 7,
      message: {
        message_id: 100,
        from: { id: 555, first_name: "Nino", last_name: "K", username: "ninok" },
        chat: { id: 555, type: "private" },
        text: "do you deliver to Batumi?",
      },
    });
    expect(out).toEqual([
      {
        externalUserId: "555",
        text: "do you deliver to Batumi?",
        externalMessageId: "100",
        displayName: "Nino K",
      },
    ]);
  });

  it("falls back to @username for the display name when no first/last name", () => {
    const [inbound] = adapter.parseInbound({
      message: { message_id: 1, from: { id: 9, username: "handle" }, chat: { id: 9, type: "private" }, text: "hi" },
    });
    expect(inbound?.displayName).toBe("@handle");
  });

  it("uses the caption for a media message and records the attachment", () => {
    const [inbound] = adapter.parseInbound({
      message: {
        message_id: 2,
        from: { id: 9, first_name: "A" },
        chat: { id: 9, type: "private" },
        caption: "is this in stock?",
        photo: [{ file_id: "x" }],
      },
    });
    expect(inbound?.text).toBe("is this in stock?");
    expect(inbound?.attachments).toEqual([{ type: "image" }]);
  });

  it("returns an attachment-only inbound with empty text (no caption)", () => {
    const [inbound] = adapter.parseInbound({
      message: { message_id: 3, from: { id: 9 }, chat: { id: 9, type: "private" }, document: { file_name: "spec.pdf", mime_type: "application/pdf" } },
    });
    expect(inbound?.text).toBe("");
    expect(inbound?.attachments).toEqual([{ type: "file", name: "spec.pdf", mimeType: "application/pdf" }]);
  });

  it("ignores a service message with neither text nor media", () => {
    expect(adapter.parseInbound({ message: { message_id: 4, from: { id: 9 }, chat: { id: 9, type: "private" } } })).toEqual([]);
  });

  it("ignores non-message updates (edits, callbacks, etc.)", () => {
    expect(adapter.parseInbound({ update_id: 5, edited_message: { message_id: 1, from: { id: 9 }, text: "changed" } })).toEqual([]);
  });

  it("ignores a message with no sender", () => {
    expect(adapter.parseInbound({ message: { message_id: 6, chat: { id: 9, type: "private" }, text: "x" } })).toEqual([]);
  });

  it("returns [] for junk input", () => {
    expect(adapter.parseInbound(null)).toEqual([]);
    expect(adapter.parseInbound("nope")).toEqual([]);
    expect(adapter.parseInbound(42)).toEqual([]);
  });
});

describe("TelegramChannelAdapter.sendMessage", () => {
  it("sends via a client built from the decrypted token and maps the result", async () => {
    const { factory, sends, built } = fakeClient({ ok: true, messageId: 77 });
    const adapter = new TelegramChannelAdapter({ clientFactory: factory });
    const res = await adapter.sendMessage(connection(), "555", "Yes, we deliver to Batumi.");
    expect(res).toEqual({ ok: true, externalMessageId: "77" });
    expect(built).toEqual([TOKEN]); // client built from the connection's own token
    expect(sends).toEqual([{ chatId: "555", text: "Yes, we deliver to Batumi." }]);
  });

  it("maps a Bot API failure to a typed error (never throws)", async () => {
    const { factory } = fakeClient({ ok: false, error: "chat not found" });
    const adapter = new TelegramChannelAdapter({ clientFactory: factory });
    const res = await adapter.sendMessage(connection(), "555", "hello");
    expect(res).toEqual({ ok: false, error: "chat not found" });
  });

  it("fails cleanly when the connection has no bot token", async () => {
    const { factory, built } = fakeClient();
    const adapter = new TelegramChannelAdapter({ clientFactory: factory });
    const conn = connection();
    delete (conn.credentials as Record<string, unknown>).botToken;
    const res = await adapter.sendMessage(conn, "555", "hello");
    expect(res).toEqual({ ok: false, error: "missing_bot_token" });
    expect(built).toEqual([]); // no client built without a token
  });
});
