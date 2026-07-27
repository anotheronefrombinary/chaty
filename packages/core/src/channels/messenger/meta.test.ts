/**
 * Meta (Messenger) adapter tests (§11.1). Pure adapter unit tests — no DB, no
 * network: live HTTP goes through a mock MetaGraphClient / injected fetch.
 * Covers the four scoped cases at the messenger layer: challenge verify,
 * signature reject, messenger inbound parse, and inbound → send.
 */
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ChannelConnection, ChannelWebhookRequest } from "../types";
import {
  createMetaGraphClient,
  MetaChannelAdapter,
  parseMetaEntries,
  verifyMetaChallenge,
  verifyMetaSignature,
  type MetaGraphClient,
  type MetaSendArgs,
} from "./meta";

const APP_SECRET = "app-secret-123";
const VERIFY_TOKEN = "verify-token-xyz";
const ENV = { META_APP_SECRET: APP_SECRET, META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN };

function sign(rawBody: string, secret = APP_SECRET): string {
  return "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function recordingClient(): { client: MetaGraphClient; sent: MetaSendArgs[] } {
  const sent: MetaSendArgs[] = [];
  return {
    sent,
    client: {
      async sendText(args) {
        sent.push(args);
        return { ok: true, externalMessageId: `mid-${sent.length}` };
      },
    },
  };
}

const messengerConn: ChannelConnection = {
  id: "conn-1",
  tenantId: "tenant-1",
  platform: "messenger",
  externalRef: "PAGE_1",
  status: "active",
  credentials: { pageId: "PAGE_1", pageAccessToken: "PAGE_TOKEN_1" },
};

/** A minimal page messaging webhook body. */
function pageBody(over: { text?: string; extras?: Record<string, unknown> } = {}) {
  return {
    object: "page",
    entry: [
      {
        id: "PAGE_1",
        time: 1_700_000_000,
        messaging: [
          {
            sender: { id: "PSID_1" },
            recipient: { id: "PAGE_1" },
            timestamp: 1_700_000_000,
            message: { mid: "m.1", text: over.text ?? "do you ship to Batumi?", ...over.extras },
          },
        ],
      },
    ],
  };
}

describe("verifyMetaChallenge (GET handshake)", () => {
  it("echoes hub.challenge when mode+token match", () => {
    const r = verifyMetaChallenge(
      { "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "CH-42" },
      VERIFY_TOKEN,
    );
    expect(r).toEqual({ ok: true, challengeResponse: "CH-42" });
  });

  it("rejects a wrong verify token", () => {
    const r = verifyMetaChallenge(
      { "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "CH-42" },
      VERIFY_TOKEN,
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("bad_verify_token");
  });

  it("rejects a non-subscribe mode", () => {
    const r = verifyMetaChallenge({ "hub.mode": "unsubscribe", "hub.challenge": "x" }, VERIFY_TOKEN);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("bad_mode");
  });

  it("adapter.verifyWebhook (GET) returns the challenge", () => {
    const adapter = new MetaChannelAdapter({ platform: "messenger", webhookObject: "page", env: ENV });
    const req: ChannelWebhookRequest = {
      method: "GET",
      headers: {},
      rawBody: "",
      query: { "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "CH-9" },
      connection: messengerConn,
      env: ENV,
    };
    expect(adapter.verifyWebhook(req)).toEqual({ ok: true, challengeResponse: "CH-9" });
  });
});

describe("verifyMetaSignature (X-Hub-Signature-256)", () => {
  it("accepts a correct signature", () => {
    const raw = JSON.stringify(pageBody());
    expect(verifyMetaSignature(raw, sign(raw), APP_SECRET)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const raw = JSON.stringify(pageBody());
    const sig = sign(raw);
    expect(verifyMetaSignature(raw + " ", sig, APP_SECRET)).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    const raw = JSON.stringify(pageBody());
    expect(verifyMetaSignature(raw, sign(raw, "other-secret"), APP_SECRET)).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(verifyMetaSignature("{}", undefined, APP_SECRET)).toBe(false);
    expect(verifyMetaSignature("{}", null, APP_SECRET)).toBe(false);
  });

  it("adapter.verifyWebhook (POST) rejects a bad signature but accepts a good one", () => {
    const adapter = new MetaChannelAdapter({ platform: "messenger", webhookObject: "page", env: ENV });
    const raw = JSON.stringify(pageBody());
    const base = { method: "POST", rawBody: raw, query: {}, connection: messengerConn, env: ENV };
    expect(adapter.verifyWebhook({ ...base, headers: { "x-hub-signature-256": "sha256=deadbeef" } }).ok).toBe(false);
    expect(adapter.verifyWebhook({ ...base, headers: { "x-hub-signature-256": sign(raw) } }).ok).toBe(true);
    // header casing tolerated
    expect(adapter.verifyWebhook({ ...base, headers: { "X-Hub-Signature-256": sign(raw) } }).ok).toBe(true);
  });

  it("adapter.verifyWebhook (POST) fails closed when the app secret is unset", () => {
    const adapter = new MetaChannelAdapter({ platform: "messenger", webhookObject: "page", env: {} });
    const r = adapter.verifyWebhook({
      method: "POST",
      headers: { "x-hub-signature-256": "sha256=x" },
      rawBody: "{}",
      query: {},
      connection: messengerConn,
      env: {},
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("app_secret_missing");
  });
});

describe("parseInbound (messenger page payload)", () => {
  const adapter = new MetaChannelAdapter({ platform: "messenger", webhookObject: "page", env: ENV });

  it("normalizes a text message with the sender PSID + mid", () => {
    const [inbound, ...rest] = adapter.parseInbound(pageBody({ text: "hi there" }));
    expect(rest).toEqual([]);
    expect(inbound).toMatchObject({ externalUserId: "PSID_1", text: "hi there", externalMessageId: "m.1" });
  });

  it("skips echoes of our own outbound (is_echo)", () => {
    expect(adapter.parseInbound(pageBody({ extras: { is_echo: true } }))).toEqual([]);
  });

  it("skips delivery / read receipts (no message field)", () => {
    const body = {
      object: "page",
      entry: [{ id: "PAGE_1", messaging: [{ sender: { id: "PSID_1" }, delivery: { mids: ["m.1"], watermark: 1 } }] }],
    };
    expect(adapter.parseInbound(body)).toEqual([]);
  });

  it("keeps an attachment-only message with empty text", () => {
    const body = {
      object: "page",
      entry: [
        {
          id: "PAGE_1",
          messaging: [
            {
              sender: { id: "PSID_1" },
              message: { mid: "m.2", attachments: [{ type: "image", payload: { url: "https://x/y.jpg" } }] },
            },
          ],
        },
      ],
    };
    const [inbound] = adapter.parseInbound(body);
    expect(inbound?.text).toBe("");
    expect(inbound?.attachments).toEqual([{ type: "image", url: "https://x/y.jpg" }]);
  });

  it("ignores a body whose object is not 'page'", () => {
    expect(parseMetaEntries({ object: "instagram", entry: [] }, "page")).toEqual([]);
  });

  it("groups messages by entry id via parseEntries", () => {
    const entries = adapter.parseEntries(pageBody());
    expect(entries).toHaveLength(1);
    expect(entries[0]?.pageId).toBe("PAGE_1");
    expect(entries[0]?.messages).toHaveLength(1);
  });
});

describe("sendMessage (inbound → send)", () => {
  it("sends the reply text to the sender via the Graph client", async () => {
    const { client, sent } = recordingClient();
    const adapter = new MetaChannelAdapter({ platform: "messenger", webhookObject: "page", client, env: ENV });

    // inbound → (agent would reply here) → send
    const [inbound] = adapter.parseInbound(pageBody());
    const reply = "Yes, we deliver to Batumi.";
    const res = await adapter.sendMessage(messengerConn, inbound!.externalUserId, reply);

    expect(res.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      pageAccessToken: "PAGE_TOKEN_1",
      recipientId: "PSID_1",
      text: reply,
      platform: "messenger",
    });
  });

  it("fails cleanly on malformed (undecryptable-shaped) credentials", async () => {
    const { client } = recordingClient();
    const adapter = new MetaChannelAdapter({ platform: "messenger", webhookObject: "page", client, env: ENV });
    const bad: ChannelConnection = { ...messengerConn, credentials: { pageId: "PAGE_1" } };
    const res = await adapter.sendMessage(bad, "PSID_1", "hi");
    expect(res).toEqual({ ok: false, error: "invalid_credentials" });
  });
});

describe("createMetaGraphClient (default fetch client, mocked fetch)", () => {
  it("POSTs to /me/messages with the token + RESPONSE type and returns the message id", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ recipient_id: "PSID_1", message_id: "mid.abc" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const client = createMetaGraphClient({ fetchImpl: fetchImpl as unknown as typeof fetch, graphVersion: "v21.0" });
    const res = await client.sendText({ pageAccessToken: "TOK", recipientId: "PSID_1", text: "hi", platform: "messenger" });

    expect(res).toEqual({ ok: true, externalMessageId: "mid.abc" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toContain("/v21.0/me/messages");
    expect(String(url)).toContain("access_token=TOK");
    const body = JSON.parse(init.body as string);
    expect(body).toEqual({ recipient: { id: "PSID_1" }, message: { text: "hi" }, messaging_type: "RESPONSE" });
  });

  it("returns a secret-free error string on a Graph error response", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "Invalid OAuth token", code: 190 } }), { status: 400 }),
    );
    const client = createMetaGraphClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const res = await client.sendText({ pageAccessToken: "TOK", recipientId: "PSID_1", text: "hi", platform: "messenger" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("code=190");
    expect(res.error).not.toContain("TOK");
    // Item 3: the raw numeric code is threaded through separately from the
    // formatted message string, for the webhook layer's needs_reauth flip.
    expect(res.errorCode).toBe(190);
  });
});
