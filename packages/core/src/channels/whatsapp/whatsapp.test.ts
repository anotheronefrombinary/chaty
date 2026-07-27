/**
 * WhatsAppChannelAdapter unit tests (SPEC §11.1) — fully offline: a MOCK Graph
 * client + injected fetch, no live credential, no network, no DB.
 *
 * Covers the task's required cases: GET challenge verification, POST signature
 * reject, webhook → normalized inbound, sendMessage (success + the 24h-window
 * graceful failure), plus the HTTP client's request shape and the dormant-by-
 * default registration gate.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ChannelAdapterRegistry } from "../registry";
import type { ChannelConnection, ChannelWebhookRequest } from "../types";
import { WhatsAppChannelAdapter } from "./adapter";
import {
  HttpWhatsAppGraphClient,
  WHATSAPP_WINDOW_ERROR_CODE,
  type WhatsAppFetchLike,
  type WhatsAppGraphClient,
  type WhatsAppSendResult,
  type WhatsAppSendTextParams,
} from "./client";
import { parseWhatsAppBatches } from "./parse";
import { isWhatsAppChannelEnabled, registerWhatsAppAdapter } from "./index";

const APP_SECRET = "meta-app-secret-abc";
const VERIFY_TOKEN = "chaty-verify-token-xyz";

/** A recording WhatsAppGraphClient that returns a scripted result. */
class MockGraphClient implements WhatsAppGraphClient {
  readonly calls: WhatsAppSendTextParams[] = [];
  constructor(private readonly result: WhatsAppSendResult = { ok: true, messageId: "wamid.OUT1" }) {}
  async sendText(params: WhatsAppSendTextParams): Promise<WhatsAppSendResult> {
    this.calls.push(params);
    return this.result;
  }
}

function conn(credentials: Record<string, unknown>): ChannelConnection {
  return {
    id: "conn-1",
    tenantId: "tenant-1",
    platform: "whatsapp",
    externalRef: "106540352242922",
    status: "active",
    credentials,
  };
}

function req(partial: Partial<ChannelWebhookRequest>): ChannelWebhookRequest {
  return {
    method: "POST",
    headers: {},
    rawBody: "",
    query: {},
    connection: conn({ accessToken: "t", phoneNumberId: "106540352242922" }),
    env: { WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN },
    ...partial,
  };
}

function sign(body: string, secret = APP_SECRET): string {
  return "sha256=" + createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

/** A realistic Cloud webhook body with one text message. */
function inboundBody(phoneNumberId = "106540352242922", text = "Does it come in blue?") {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "102290129340398",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550783881", phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: "Sheena Nelson" }, wa_id: "16505551234" }],
              messages: [
                { from: "16505551234", id: "wamid.IN1", timestamp: "1749416383", type: "text", text: { body: text } },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe("WhatsAppChannelAdapter.verifyWebhook — GET challenge", () => {
  const adapter = new WhatsAppChannelAdapter({ client: new MockGraphClient() });

  it("echoes hub.challenge when the verify token matches", () => {
    const v = adapter.verifyWebhook(
      req({
        method: "GET",
        query: { "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "1158201444" },
      }),
    );
    expect(v.ok).toBe(true);
    expect(v.challengeResponse).toBe("1158201444");
  });

  it("rejects a wrong verify token", () => {
    const v = adapter.verifyWebhook(
      req({
        method: "GET",
        query: { "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "x" },
      }),
    );
    expect(v.ok).toBe(false);
    expect(v.challengeResponse).toBeUndefined();
    expect(v.reason).toBe("bad_verify_token");
  });

  it("rejects a non-subscribe mode", () => {
    const v = adapter.verifyWebhook(
      req({ method: "GET", query: { "hub.mode": "unsubscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "x" } }),
    );
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("bad_mode");
  });

  it("is not_configured when the verify token env is unset", () => {
    const v = adapter.verifyWebhook(
      req({ method: "GET", env: {}, query: { "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "x" } }),
    );
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("not_configured");
  });
});

describe("WhatsAppChannelAdapter.verifyWebhook — POST signature", () => {
  const adapter = new WhatsAppChannelAdapter({ client: new MockGraphClient() });

  it("accepts a correct X-Hub-Signature-256", () => {
    const raw = JSON.stringify(inboundBody());
    const v = adapter.verifyWebhook(req({ rawBody: raw, headers: { "x-hub-signature-256": sign(raw) } }));
    expect(v.ok).toBe(true);
  });

  it("rejects a tampered body (signature no longer matches)", () => {
    const raw = JSON.stringify(inboundBody());
    const header = sign(raw);
    const tampered = raw.replace("blue", "red");
    const v = adapter.verifyWebhook(req({ rawBody: tampered, headers: { "x-hub-signature-256": header } }));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("bad_signature");
  });

  it("rejects a signature made with the wrong secret", () => {
    const raw = JSON.stringify(inboundBody());
    const v = adapter.verifyWebhook(req({ rawBody: raw, headers: { "x-hub-signature-256": sign(raw, "not-the-secret") } }));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("bad_signature");
  });

  it("rejects a missing signature header", () => {
    const raw = JSON.stringify(inboundBody());
    const v = adapter.verifyWebhook(req({ rawBody: raw, headers: {} }));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("bad_signature");
  });

  it("is not_configured when the app secret env is unset", () => {
    const raw = JSON.stringify(inboundBody());
    const v = adapter.verifyWebhook(req({ rawBody: raw, env: {}, headers: { "x-hub-signature-256": sign(raw) } }));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("not_configured");
  });
});

describe("WhatsAppChannelAdapter.parseInbound", () => {
  const adapter = new WhatsAppChannelAdapter({ client: new MockGraphClient() });

  it("normalizes a text message with sender id, name and message id", () => {
    const out = adapter.parseInbound(inboundBody());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      externalUserId: "16505551234",
      text: "Does it come in blue?",
      displayName: "Sheena Nelson",
      externalMessageId: "wamid.IN1",
    });
  });

  it("ignores delivery/read status events (no customer text)", () => {
    const body = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "1", phone_number_id: "106540352242922" },
                statuses: [{ id: "wamid.OUT", status: "delivered", timestamp: "1", recipient_id: "16505551234" }],
              },
            },
          ],
        },
      ],
    };
    expect(adapter.parseInbound(body)).toHaveLength(0);
  });

  it("surfaces media (image) as an attachment plus its caption", () => {
    const body = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "1", phone_number_id: "106540352242922" },
                contacts: [{ profile: { name: "Sheena" }, wa_id: "16505551234" }],
                messages: [
                  {
                    from: "16505551234",
                    id: "wamid.IMG",
                    timestamp: "1",
                    type: "image",
                    image: { id: "media-123", mime_type: "image/jpeg", caption: "this one?" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const out = adapter.parseInbound(body);
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toBe("this one?");
    expect(out[0]!.attachments?.[0]).toMatchObject({ type: "image", url: "media-123", mimeType: "image/jpeg" });
  });

  it("groups messages by phone_number_id (parseWhatsAppBatches)", () => {
    const batches = parseWhatsAppBatches(inboundBody("999888777"));
    expect(batches).toHaveLength(1);
    expect(batches[0]!.phoneNumberId).toBe("999888777");
    expect(batches[0]!.messages[0]!.externalUserId).toBe("16505551234");
  });

  it("returns [] for a garbage body", () => {
    expect(adapter.parseInbound({ nope: true })).toEqual([]);
    expect(adapter.parseInbound(null)).toEqual([]);
    expect(adapter.parseInbound("string")).toEqual([]);
  });
});

describe("WhatsAppChannelAdapter.sendMessage", () => {
  it("sends via the Graph client using the connection's decrypted credentials", async () => {
    const client = new MockGraphClient({ ok: true, messageId: "wamid.OUT9" });
    const adapter = new WhatsAppChannelAdapter({ client });
    const res = await adapter.sendMessage(
      conn({ accessToken: "SECRET-TOKEN", phoneNumberId: "106540352242922" }),
      "16505551234",
      "Yes — the blue ships tomorrow.",
    );
    expect(res.ok).toBe(true);
    expect(res.externalMessageId).toBe("wamid.OUT9");
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({
      phoneNumberId: "106540352242922",
      accessToken: "SECRET-TOKEN",
      to: "16505551234",
      body: "Yes — the blue ships tomorrow.",
    });
  });

  it("fails cleanly (no throw) when credentials are missing", async () => {
    const client = new MockGraphClient();
    const adapter = new WhatsAppChannelAdapter({ client });
    const res = await adapter.sendMessage(conn({ phoneNumberId: "106540352242922" }), "16505551234", "hi");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("missing_credentials");
    expect(client.calls).toHaveLength(0);
  });

  it("maps the 24h-window rejection (131047) to outside_24h_window, gracefully", async () => {
    const client = new MockGraphClient({ ok: false, outsideWindow: true, errorCode: WHATSAPP_WINDOW_ERROR_CODE, error: "..." });
    const adapter = new WhatsAppChannelAdapter({ client });
    const res = await adapter.sendMessage(
      conn({ accessToken: "t", phoneNumberId: "106540352242922" }),
      "16505551234",
      "reply",
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBe("outside_24h_window");
    // Item 3: errorCode is threaded through even on the outside_24h_window path.
    expect(res.errorCode).toBe(WHATSAPP_WINDOW_ERROR_CODE);
  });

  it("passes through a generic Graph error", async () => {
    const client = new MockGraphClient({ ok: false, error: "HTTP 401" });
    const adapter = new WhatsAppChannelAdapter({ client });
    const res = await adapter.sendMessage(conn({ accessToken: "t", phoneNumberId: "x" }), "1", "r");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("HTTP 401");
  });

  it("passes through the Graph client's numeric errorCode (item 3 — the needs_reauth seam)", async () => {
    const client = new MockGraphClient({ ok: false, error: "Invalid OAuth access token", errorCode: 190 });
    const adapter = new WhatsAppChannelAdapter({ client });
    const res = await adapter.sendMessage(conn({ accessToken: "t", phoneNumberId: "106540352242922" }), "1", "r");
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe(190);
  });

  it("inbound → reply → send: end-to-end with a mock Graph client", async () => {
    const client = new MockGraphClient({ ok: true, messageId: "wamid.REPLY" });
    const adapter = new WhatsAppChannelAdapter({ client });
    const connection = conn({ accessToken: "t", phoneNumberId: "106540352242922" });
    const [msg] = adapter.parseInbound(inboundBody());
    // (the dispatcher would call runAgent here; we assert the send leg)
    const res = await adapter.sendMessage(connection, msg!.externalUserId, "Yes, in blue.");
    expect(res.ok).toBe(true);
    expect(client.calls[0]).toMatchObject({ to: "16505551234", body: "Yes, in blue." });
  });
});

describe("HttpWhatsAppGraphClient (injected fetch)", () => {
  it("POSTs the correct URL, bearer auth and text payload", async () => {
    let captured: { url: string; init: Parameters<WhatsAppFetchLike>[1] } | null = null;
    const fetchImpl: WhatsAppFetchLike = async (url, init) => {
      captured = { url, init };
      return { ok: true, status: 200, text: async () => JSON.stringify({ messages: [{ id: "wamid.HTTP" }] }) };
    };
    const client = new HttpWhatsAppGraphClient({ fetchImpl, apiVersion: "v25.0", baseUrl: "https://graph.facebook.com" });
    const res = await client.sendText({ phoneNumberId: "106540352242922", accessToken: "TKN", to: "16505551234", body: "hello" });
    expect(res.ok).toBe(true);
    expect(res.messageId).toBe("wamid.HTTP");
    expect(captured!.url).toBe("https://graph.facebook.com/v25.0/106540352242922/messages");
    expect(captured!.init.headers.authorization).toBe("Bearer TKN");
    const sent = JSON.parse(captured!.init.body);
    expect(sent).toMatchObject({ messaging_product: "whatsapp", to: "16505551234", type: "text", text: { body: "hello" } });
  });

  it("maps a 131047 error envelope to outsideWindow", async () => {
    const fetchImpl: WhatsAppFetchLike = async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: { message: "24h passed", code: WHATSAPP_WINDOW_ERROR_CODE } }),
    });
    const client = new HttpWhatsAppGraphClient({ fetchImpl });
    const res = await client.sendText({ phoneNumberId: "x", accessToken: "t", to: "1", body: "b" });
    expect(res.ok).toBe(false);
    expect(res.outsideWindow).toBe(true);
    expect(res.errorCode).toBe(WHATSAPP_WINDOW_ERROR_CODE);
  });

  it("never throws on a network error", async () => {
    const fetchImpl: WhatsAppFetchLike = async () => {
      throw new Error("ECONNRESET");
    };
    const client = new HttpWhatsAppGraphClient({ fetchImpl });
    const res = await client.sendText({ phoneNumberId: "x", accessToken: "t", to: "1", body: "b" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("ECONNRESET");
  });
});

describe("registration is dormant by default", () => {
  it("isWhatsAppChannelEnabled reads the arm switch", () => {
    expect(isWhatsAppChannelEnabled({})).toBe(false);
    expect(isWhatsAppChannelEnabled({ WHATSAPP_CHANNEL_ENABLED: "0" })).toBe(false);
    expect(isWhatsAppChannelEnabled({ WHATSAPP_CHANNEL_ENABLED: "1" })).toBe(true);
    expect(isWhatsAppChannelEnabled({ WHATSAPP_CHANNEL_ENABLED: "true" })).toBe(true);
  });

  it("registerWhatsAppAdapter installs the adapter on a registry when explicitly called", () => {
    const registry = new ChannelAdapterRegistry();
    expect(registry.has("whatsapp")).toBe(false);
    const adapter = registerWhatsAppAdapter(registry, { client: new MockGraphClient() });
    expect(registry.get("whatsapp")).toBe(adapter);
  });
});
