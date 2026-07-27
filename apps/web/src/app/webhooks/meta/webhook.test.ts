/**
 * Meta shared-webhook handler tests (§11.1). The handler is fully DI: the
 * adapter, the connection resolver, and the dispatcher are injected, so these
 * exercise verification + routing + inbound→agent→send WITHOUT a DB or network.
 * (The real dispatchInbound is covered against the DB in @chaty/core's
 * dispatch.test.ts; the real MetaChannelAdapter in the core adapter tests.)
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelDispatchResult,
  ChannelSendResult,
  ChannelTenant,
  DispatchInboundInput,
} from "@chaty/core";
import {
  handleMetaWebhook,
  renderMetaResponse,
  type MetaPlatform,
  type MetaWebhookDeps,
} from "./_lib";

const APP_SECRET = "app-secret";
const VERIFY_TOKEN = "verify-token";

function sign(raw: string, secret = APP_SECRET): string {
  return "sha256=" + createHmac("sha256", secret).update(raw, "utf8").digest("hex");
}

type SentRecord = { connId: string; externalUserId: string; text: string };

function fakeAdapter(
  platform: MetaPlatform,
  sendResult: ChannelSendResult = { ok: true, externalMessageId: "s1" },
): ChannelAdapter & { sent: SentRecord[] } {
  const sent: SentRecord[] = [];
  return {
    platform,
    sent,
    verifyWebhook: () => ({ ok: true }),
    parseInbound(body: unknown) {
      const b = body as { entry?: Array<{ messaging?: Array<Record<string, unknown>> }> };
      const out = [];
      for (const entry of b.entry ?? []) {
        for (const ev of entry.messaging ?? []) {
          const sender = ev.sender as { id?: unknown } | undefined;
          const message = ev.message as { text?: unknown; mid?: unknown } | undefined;
          if (sender?.id && typeof message?.text === "string") {
            out.push({
              externalUserId: String(sender.id),
              text: message.text,
              ...(typeof message.mid === "string" ? { externalMessageId: message.mid } : {}),
            });
          }
        }
      }
      return out;
    },
    async sendMessage(conn: ChannelConnection, externalUserId: string, text: string) {
      sent.push({ connId: conn.id, externalUserId, text });
      return sendResult;
    },
  };
}

const tenant: ChannelTenant = { id: "t1", name: "Acme", agentPaused: false, litellmKey: null, settings: {} };

function connection(platform: MetaPlatform, pageId: string): ChannelConnection {
  return {
    id: `conn-${pageId}`,
    tenantId: "t1",
    platform,
    externalRef: pageId,
    status: "active",
    credentials: { pageId, pageAccessToken: "tok" },
  };
}

const REPLIED: ChannelDispatchResult = {
  status: "replied",
  conversationId: "conv-1",
  text: "Yes, we deliver to Batumi.",
  handoff: false,
  usage: { inputTokens: 3, outputTokens: 2 },
};

interface Harness {
  deps: MetaWebhookDeps;
  adapters: Record<MetaPlatform, ChannelAdapter & { sent: SentRecord[] }>;
  dispatchCalls: DispatchInboundInput[];
  dedupeCalls: string[];
  markNeedsReauthCalls: Array<{ tenantId: string; id: string }>;
}

function harness(
  over: {
    dispatchResult?: ChannelDispatchResult;
    adapterFor?: (p: MetaPlatform) => ChannelAdapter | undefined;
    dedupe?: (eventId: string) => Promise<boolean>;
    sendResult?: ChannelSendResult;
  } = {},
): Harness {
  const adapters = {
    messenger: fakeAdapter("messenger", over.sendResult),
    instagram: fakeAdapter("instagram", over.sendResult),
  };
  const dispatchCalls: DispatchInboundInput[] = [];
  const dedupeCalls: string[] = [];
  const markNeedsReauthCalls: Array<{ tenantId: string; id: string }> = [];
  const deps: MetaWebhookDeps = {
    appSecret: APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    getAdapter: over.adapterFor ?? ((p) => adapters[p]),
    resolveConnection: async (platform, pageId) => ({ tenant, connection: connection(platform, pageId) }),
    runAgent: async () => ({ text: "unused", handoff: false, usage: {} }),
    dispatch: async (input) => {
      dispatchCalls.push(input);
      return over.dispatchResult ?? REPLIED;
    },
    dedupe: async (eventId) => {
      dedupeCalls.push(eventId);
      return over.dedupe ? over.dedupe(eventId) : false;
    },
    markNeedsReauth: async (tenantId, id) => {
      markNeedsReauthCalls.push({ tenantId, id });
    },
    env: {},
  };
  return { deps, adapters, dispatchCalls, dedupeCalls, markNeedsReauthCalls };
}

function messengerBody() {
  return JSON.stringify({
    object: "page",
    entry: [{ id: "PAGE_1", messaging: [{ sender: { id: "PSID_1" }, message: { mid: "m.1", text: "do you deliver?" } }] }],
  });
}
function instagramBody() {
  return JSON.stringify({
    object: "instagram",
    entry: [{ id: "IG_1", messaging: [{ sender: { id: "IGSID_1" }, message: { mid: "ig.1", text: "in stock?" } }] }],
  });
}

async function post(raw: string, deps: MetaWebhookDeps, sig = sign(raw)) {
  return handleMetaWebhook({ method: "POST", query: {}, rawBody: raw, headers: { "x-hub-signature-256": sig } }, deps);
}

describe("Meta webhook — GET subscription handshake", () => {
  it("echoes hub.challenge when the verify token matches", async () => {
    const { deps } = harness();
    const res = await handleMetaWebhook(
      { method: "GET", rawBody: "", headers: {}, query: { "hub.mode": "subscribe", "hub.verify_token": VERIFY_TOKEN, "hub.challenge": "CH-1" } },
      deps,
    );
    expect(res).toEqual({ status: 200, challenge: "CH-1" });
    const rendered = renderMetaResponse(res);
    expect(rendered.status).toBe(200);
    expect(await rendered.text()).toBe("CH-1");
  });

  it("rejects a wrong verify token with 403", async () => {
    const { deps } = harness();
    const res = await handleMetaWebhook(
      { method: "GET", rawBody: "", headers: {}, query: { "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "CH-1" } },
      deps,
    );
    expect(res.status).toBe(403);
  });
});

describe("Meta webhook — POST verification", () => {
  it("rejects an invalid signature with 401 (no dispatch)", async () => {
    const { deps, dispatchCalls } = harness();
    const res = await post(messengerBody(), deps, "sha256=deadbeef");
    expect(res.status).toBe(401);
    expect(dispatchCalls).toHaveLength(0);
  });

  it("returns 503 when the app secret is unset (DORMANT)", async () => {
    const { deps } = harness();
    const res = await post(messengerBody(), { ...deps, appSecret: null });
    expect(res.status).toBe(503);
  });
});

describe("Meta webhook — messenger inbound → agent → send", () => {
  it("dispatches through the agent and sends the reply back to the PSID", async () => {
    const { deps, adapters, dispatchCalls } = harness();
    const raw = messengerBody();
    const res = await post(raw, deps);

    expect(res).toEqual({ status: 200, body: { ok: true, handled: 1, delivered: 1 } });
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0]!.connection.platform).toBe("messenger");
    expect(dispatchCalls[0]!.inbound).toMatchObject({ externalUserId: "PSID_1", text: "do you deliver?" });
    // sent via the messenger adapter, not the instagram one
    expect(adapters.messenger.sent).toEqual([{ connId: "conn-PAGE_1", externalUserId: "PSID_1", text: REPLIED.text }]);
    expect(adapters.instagram.sent).toEqual([]);
  });

  it("does not send when the thread is human-owned (queued) or paused (skipped)", async () => {
    const { deps, adapters } = harness({ dispatchResult: { status: "queued", conversationId: "c", reason: "human_takeover" } });
    const res = await post(messengerBody(), deps);
    expect(res.body).toMatchObject({ handled: 1, delivered: 0 });
    expect(adapters.messenger.sent).toEqual([]);
  });

  // Whole-branch review item 3: the needs_reauth lifecycle is otherwise
  // unreachable (every SP1 connect row has expires_at: null, C6, so the
  // token-refresh sweep never sees it) — a send-time Graph 190 is the ONLY
  // observable trigger.
  it("flips the connection to needs_reauth on a Graph-190 send failure (item 3)", async () => {
    const { deps, markNeedsReauthCalls } = harness({
      sendResult: { ok: false, error: "Error validating access token", errorCode: 190 },
    });
    const res = await post(messengerBody(), deps);
    expect(res.body).toMatchObject({ handled: 1, delivered: 0 });
    expect(markNeedsReauthCalls).toEqual([{ tenantId: "t1", id: "conn-PAGE_1" }]);
  });

  it("does NOT flip to needs_reauth on a non-190 send failure", async () => {
    const { deps, markNeedsReauthCalls } = harness({
      sendResult: { ok: false, error: "Temporary Graph outage" },
    });
    await post(messengerBody(), deps);
    expect(markNeedsReauthCalls).toEqual([]);
  });

  it("a markNeedsReauth failure is swallowed (best-effort) — the webhook still answers 200", async () => {
    const { deps } = harness({
      sendResult: { ok: false, error: "Error validating access token", errorCode: 190 },
    });
    const res = await post(messengerBody(), {
      ...deps,
      markNeedsReauth: async () => {
        throw new Error("simulated DB failure");
      },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ handled: 1, delivered: 0 });
  });
});

describe("Meta webhook — instagram inbound routing", () => {
  it("routes an object:'instagram' delivery to the instagram adapter", async () => {
    const { deps, adapters, dispatchCalls } = harness();
    const res = await post(instagramBody(), deps);
    expect(res.body).toMatchObject({ handled: 1, delivered: 1 });
    expect(dispatchCalls[0]!.connection.platform).toBe("instagram");
    expect(adapters.instagram.sent).toEqual([{ connId: "conn-IG_1", externalUserId: "IGSID_1", text: REPLIED.text }]);
    expect(adapters.messenger.sent).toEqual([]);
  });
});

describe("Meta webhook — dormant / ignorable deliveries", () => {
  it("ignores an unknown object (200, no dispatch)", async () => {
    const { deps, dispatchCalls } = harness();
    const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
    const res = await post(raw, deps);
    expect(res.body).toMatchObject({ ok: true, ignored: "unknown_object" });
    expect(dispatchCalls).toHaveLength(0);
  });

  it("no-ops when no adapter is registered (barrel not wired yet)", async () => {
    const { deps, dispatchCalls } = harness({ adapterFor: () => undefined });
    const res = await post(messengerBody(), deps);
    expect(res.body).toMatchObject({ ok: true, ignored: "adapter_not_registered", platform: "messenger" });
    expect(dispatchCalls).toHaveLength(0);
  });

  it("skips an entry with no matching connection", async () => {
    const { deps, adapters } = harness();
    const res = await post(messengerBody(), { ...deps, resolveConnection: async () => null });
    expect(res.body).toMatchObject({ handled: 0, delivered: 0 });
    expect(adapters.messenger.sent).toEqual([]);
  });

  it("skips an already-processed message id (at-least-once idempotency)", async () => {
    const { deps, adapters, dispatchCalls, dedupeCalls } = harness({ dedupe: async () => true });
    const res = await post(messengerBody(), deps);
    expect(dedupeCalls).toEqual(["m.1"]);
    expect(res.body).toMatchObject({ handled: 0, delivered: 0 });
    expect(dispatchCalls).toHaveLength(0);
    expect(adapters.messenger.sent).toEqual([]);
  });
});
