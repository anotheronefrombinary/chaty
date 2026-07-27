/**
 * WhatsApp webhook _lib orchestration tests (SPEC §11.1) — fully offline: a FAKE
 * ChannelAdapter (verify/parse/send), a fake connection resolver, and a stubbed
 * dispatch (the REAL dispatchInbound routing is covered by core's dispatch.test).
 *
 * Proves the route contract:
 *  - GET hub.challenge: dormant → 403; armed + valid → echoes the challenge;
 *  - POST bad signature → 401, no dispatch, no send;
 *  - POST valid signature → resolve → dispatch → reply sent back via the adapter;
 *  - a send failure (24h window) is swallowed (still 200, no throw);
 *  - Meta re-delivery of the same wamid is idempotent (dispatched once);
 *  - an unknown phone_number_id / dormant adapter is a clean skip / 503.
 */
import { describe, expect, it } from "vitest";
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelDispatchResult,
  ChannelResolution,
  ChannelSendResult,
  ChannelTenant,
  ChannelWebhookRequest,
  NormalizedInbound,
  WebhookVerification,
} from "@chaty/core";
import {
  handleWhatsAppVerification,
  handleWhatsAppWebhook,
  type WhatsAppDispatch,
  type WhatsAppWebhookDeps,
} from "./_lib";

const PHONE_ID = "106540352242922";
const GOOD_SIG = "good-sig";

/** A fake adapter: GET echoes the challenge; POST accepts only GOOD_SIG. */
class FakeAdapter implements ChannelAdapter {
  readonly platform = "whatsapp" as const;
  readonly sent: Array<{ to: string; text: string }> = [];
  constructor(private readonly sendResult: ChannelSendResult = { ok: true, externalMessageId: "wamid.OUT" }) {}

  verifyWebhook(req: ChannelWebhookRequest): WebhookVerification {
    if (req.method === "GET") {
      const c = req.query["hub.challenge"];
      return req.query["hub.verify_token"] === "vt" && typeof c === "string"
        ? { ok: true, challengeResponse: c }
        : { ok: false, reason: "bad_verify_token" };
    }
    return req.headers["x-hub-signature-256"] === GOOD_SIG
      ? { ok: true }
      : { ok: false, reason: "bad_signature" };
  }

  parseInbound(body: unknown): NormalizedInbound[] {
    const value = body as { messages?: Array<{ from?: string; id?: string; text?: { body?: string } }> };
    if (!Array.isArray(value?.messages)) return [];
    const out: NormalizedInbound[] = [];
    for (const m of value.messages) {
      if (!m.from) continue;
      out.push({
        externalUserId: m.from,
        text: m.text?.body ?? "",
        ...(m.id ? { externalMessageId: m.id } : {}),
      });
    }
    return out;
  }

  async sendMessage(_conn: ChannelConnection, to: string, text: string): Promise<ChannelSendResult> {
    this.sent.push({ to, text });
    return this.sendResult;
  }
}

function tenant(): ChannelTenant {
  return { id: "tenant-1", name: "Shop", agentPaused: false, litellmKey: null, settings: {} };
}
function connection(): ChannelConnection {
  return {
    id: "conn-1",
    tenantId: "tenant-1",
    platform: "whatsapp",
    externalRef: PHONE_ID,
    status: "active",
    credentials: { accessToken: "t", phoneNumberId: PHONE_ID },
  };
}

/** resolver: known number → ok; anything else → not_found. */
function resolver(known = PHONE_ID): (id: string) => Promise<ChannelResolution> {
  return async (id) =>
    id === known ? { ok: true, tenant: tenant(), connection: connection() } : { ok: false, reason: "not_found" };
}

/** A dispatch stub that records calls and returns a scripted result. */
function fakeDispatch(
  result: ChannelDispatchResult = { status: "replied", conversationId: "c1", text: "REPLY", handoff: false, usage: {} },
): WhatsAppDispatch & { calls: NormalizedInbound[] } {
  const calls: NormalizedInbound[] = [];
  const fn = (async (args) => {
    calls.push(args.inbound);
    return result;
  }) as WhatsAppDispatch & { calls: NormalizedInbound[] };
  fn.calls = calls;
  return fn;
}

const runAgent = async () => ({ text: "REPLY", handoff: false, usage: {} });

function body(text = "hi there", phoneNumberId = PHONE_ID, msgId = "wamid.IN1") {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "1", phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: "Nino" }, wa_id: "995111" }],
              messages: [{ from: "995111", id: msgId, type: "text", text: { body: text } }],
            },
          },
        ],
      },
    ],
  };
}

function deps(over: Partial<WhatsAppWebhookDeps> = {}): WhatsAppWebhookDeps {
  return {
    adapter: new FakeAdapter(),
    resolveConnection: resolver(),
    runAgent,
    dispatch: fakeDispatch(),
    env: { WHATSAPP_APP_SECRET: "s", WHATSAPP_VERIFY_TOKEN: "vt" },
    ...over,
  };
}

describe("handleWhatsAppVerification (GET)", () => {
  it("echoes the challenge when armed and the token matches", async () => {
    const res = await handleWhatsAppVerification(
      { "hub.mode": "subscribe", "hub.verify_token": "vt", "hub.challenge": "42" },
      { adapter: new FakeAdapter(), env: {} },
    );
    expect(res.status).toBe(200);
    expect(res.body).toBe("42");
  });

  it("is 403 when the adapter is dormant (null)", async () => {
    const res = await handleWhatsAppVerification({ "hub.challenge": "42" }, { adapter: null, env: {} });
    expect(res.status).toBe(403);
  });

  it("is 403 on a bad verify token", async () => {
    const res = await handleWhatsAppVerification(
      { "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "42" },
      { adapter: new FakeAdapter(), env: {} },
    );
    expect(res.status).toBe(403);
  });
});

describe("handleWhatsAppWebhook (POST)", () => {
  it("503s when the channel is dormant (adapter null)", async () => {
    const res = await handleWhatsAppWebhook(JSON.stringify(body()), { "x-hub-signature-256": GOOD_SIG }, deps({ adapter: null }));
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("whatsapp_not_available");
  });

  it("401s a bad signature and never dispatches or sends", async () => {
    const adapter = new FakeAdapter();
    const dispatch = fakeDispatch();
    const res = await handleWhatsAppWebhook(JSON.stringify(body()), { "x-hub-signature-256": "bad" }, deps({ adapter, dispatch }));
    expect(res.status).toBe(401);
    expect(dispatch.calls).toHaveLength(0);
    expect(adapter.sent).toHaveLength(0);
  });

  it("valid delivery → dispatch → sends the vetted reply back", async () => {
    const adapter = new FakeAdapter();
    const dispatch = fakeDispatch();
    const res = await handleWhatsAppWebhook(JSON.stringify(body("do you ship to Batumi?")), { "x-hub-signature-256": GOOD_SIG }, deps({ adapter, dispatch }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, replied: 1 });
    expect(dispatch.calls[0]).toMatchObject({ externalUserId: "995111", text: "do you ship to Batumi?" });
    expect(adapter.sent).toEqual([{ to: "995111", text: "REPLY" }]);
  });

  it("swallows a send failure (24h window) — still 200, no throw", async () => {
    const adapter = new FakeAdapter({ ok: false, error: "outside_24h_window" });
    const res = await handleWhatsAppWebhook(JSON.stringify(body()), { "x-hub-signature-256": GOOD_SIG }, deps({ adapter }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, replied: 1 });
    expect(adapter.sent).toHaveLength(1); // attempted, failed gracefully
  });

  it("is idempotent — a re-delivered wamid is dispatched once", async () => {
    const seen = new Set<string>();
    const markInbound = async (id: string) => (seen.has(id) ? false : (seen.add(id), true));
    const adapter = new FakeAdapter();
    const dispatch = fakeDispatch();
    const raw = JSON.stringify(body("hi", PHONE_ID, "wamid.DUP"));
    await handleWhatsAppWebhook(raw, { "x-hub-signature-256": GOOD_SIG }, deps({ adapter, dispatch, markInbound }));
    const res2 = await handleWhatsAppWebhook(raw, { "x-hub-signature-256": GOOD_SIG }, deps({ adapter, dispatch, markInbound }));
    expect(dispatch.calls).toHaveLength(1);
    expect(adapter.sent).toHaveLength(1);
    expect(res2.body).toMatchObject({ ok: true });
  });

  it("skips an unknown phone_number_id without dispatching", async () => {
    const dispatch = fakeDispatch();
    const res = await handleWhatsAppWebhook(
      JSON.stringify(body("hi", "000000")),
      { "x-hub-signature-256": GOOD_SIG },
      deps({ dispatch }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, replied: 0 });
    expect(dispatch.calls).toHaveLength(0);
  });

  it("does not send when a human owns the thread (queued)", async () => {
    const adapter = new FakeAdapter();
    const dispatch = fakeDispatch({ status: "queued", conversationId: "c1", reason: "human_takeover" });
    const res = await handleWhatsAppWebhook(JSON.stringify(body()), { "x-hub-signature-256": GOOD_SIG }, deps({ adapter, dispatch }));
    expect(res.status).toBe(200);
    expect(adapter.sent).toHaveLength(0);
  });

  // Whole-branch review item 3: the needs_reauth lifecycle is otherwise
  // unreachable (every SP1 connect row has expires_at: null, C6, so the
  // token-refresh sweep never sees it) — a send-time Graph 190 is the ONLY
  // observable trigger.
  it("flips the connection to needs_reauth on a Graph-190 send failure (item 3)", async () => {
    const adapter = new FakeAdapter({ ok: false, error: "Error validating access token", errorCode: 190 });
    const markNeedsReauthCalls: Array<{ tenantId: string; id: string }> = [];
    const res = await handleWhatsAppWebhook(
      JSON.stringify(body()),
      { "x-hub-signature-256": GOOD_SIG },
      deps({
        adapter,
        markNeedsReauth: async (tenantId, id) => {
          markNeedsReauthCalls.push({ tenantId, id });
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(markNeedsReauthCalls).toEqual([{ tenantId: "tenant-1", id: "conn-1" }]);
  });

  it("does NOT flip to needs_reauth on a non-190 send failure (e.g. the 24h window)", async () => {
    const adapter = new FakeAdapter({ ok: false, error: "outside_24h_window" });
    const markNeedsReauthCalls: Array<{ tenantId: string; id: string }> = [];
    await handleWhatsAppWebhook(
      JSON.stringify(body()),
      { "x-hub-signature-256": GOOD_SIG },
      deps({
        adapter,
        markNeedsReauth: async (tenantId, id) => {
          markNeedsReauthCalls.push({ tenantId, id });
        },
      }),
    );
    expect(markNeedsReauthCalls).toEqual([]);
  });

  it("a markNeedsReauth failure is swallowed (best-effort) — the webhook still answers 200", async () => {
    const adapter = new FakeAdapter({ ok: false, error: "Error validating access token", errorCode: 190 });
    const res = await handleWhatsAppWebhook(
      JSON.stringify(body()),
      { "x-hub-signature-256": GOOD_SIG },
      deps({
        adapter,
        markNeedsReauth: async () => {
          throw new Error("simulated DB failure");
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, replied: 1 });
  });

  it("200s a signed-but-malformed body (no retry storm)", async () => {
    const res = await handleWhatsAppWebhook("{not json", { "x-hub-signature-256": GOOD_SIG }, deps());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ error: "invalid_body" });
  });
});
