/**
 * completeWhatsAppConnect unit tests (SP1 design §9) — pure, no DB, no network:
 * every Graph call goes through a mock MetaGraphClient.
 */
import { describe, expect, it } from "vitest";
import type { MetaGraphClient } from "../meta-graph";
import { completeWhatsAppConnect } from "./signup";

function notImplemented(name: string) {
  return () => {
    throw new Error(`unexpected call: ${name}`);
  };
}

function mockClient(overrides: Partial<MetaGraphClient> = {}): {
  client: MetaGraphClient;
  calls: {
    register: Array<{ phoneNumberId: string; token: string; pin: string }>;
    subscribe: Array<{ wabaId: string; token: string }>;
  };
} {
  const calls = {
    register: [] as Array<{ phoneNumberId: string; token: string; pin: string }>,
    subscribe: [] as Array<{ wabaId: string; token: string }>,
  };
  const client: MetaGraphClient = {
    exchangeCode: async (code) => ({ accessToken: `token-for-${code}`, expiresInSec: 5_184_000 }),
    getLongLivedToken: notImplemented("getLongLivedToken"),
    listManagedPages: notImplemented("listManagedPages"),
    getPageInstagram: notImplemented("getPageInstagram"),
    subscribePageApp: notImplemented("subscribePageApp"),
    unsubscribePageApp: notImplemented("unsubscribePageApp"),
    waRegisterPhone: async (phoneNumberId, token, pin) => {
      calls.register.push({ phoneNumberId, token, pin });
    },
    subscribeWabaApp: async (wabaId, token) => {
      calls.subscribe.push({ wabaId, token });
    },
    unsubscribeWabaApp: notImplemented("unsubscribeWabaApp"),
    ...overrides,
  };
  return { client, calls };
}

describe("completeWhatsAppConnect", () => {
  it("registers the phone and subscribes the WABA, returning one whatsapp ConnectedEndpoint", async () => {
    const { client, calls } = mockClient();

    const row = await completeWhatsAppConnect(client, {
      code: "SHORT_CODE",
      wabaId: "WABA_1",
      phoneNumberId: "PHONE_1",
    });

    expect(calls.register).toHaveLength(1);
    expect(calls.register[0]?.phoneNumberId).toBe("PHONE_1");
    expect(calls.register[0]?.token).toBe("token-for-SHORT_CODE");
    expect(calls.register[0]?.pin).toMatch(/^\d{6}$/);

    expect(calls.subscribe).toHaveLength(1);
    expect(calls.subscribe[0]).toEqual({ wabaId: "WABA_1", token: "token-for-SHORT_CODE" });

    expect(row).toEqual({
      platform: "whatsapp",
      externalRef: "PHONE_1",
      credentials: { accessToken: "token-for-SHORT_CODE", phoneNumberId: "PHONE_1" },
      expiresAt: null,
      metadata: { wabaId: "WABA_1" },
      status: "active",
    });
  });

  it("registers before subscribing", async () => {
    const order: string[] = [];
    const { client } = mockClient({
      waRegisterPhone: async () => {
        order.push("register");
      },
      subscribeWabaApp: async () => {
        order.push("subscribe");
      },
    });

    await completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" });

    expect(order).toEqual(["register", "subscribe"]);
  });

  it("always writes expiresAt: null, even when the client reports an expiry (C6 — a WhatsApp token doesn't carry one here)", async () => {
    const { client } = mockClient({
      exchangeCode: async () => ({ accessToken: "TOKEN_WITH_EXPIRY", expiresInSec: 5_184_000 }),
    });

    const row = await completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" });

    expect(row.expiresAt).toBeNull();
  });

  it("surfaces a subscribeWabaApp failure as a rejected promise, not a silent success", async () => {
    const { client, calls } = mockClient({
      subscribeWabaApp: async () => {
        throw new Error("graph_error: subscribed_apps failed");
      },
    });

    await expect(
      completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" }),
    ).rejects.toThrow("graph_error: subscribed_apps failed");

    // Registration ran (it precedes the subscribe step) — what matters is the
    // overall completion did NOT resolve to a row a route could persist.
    expect(calls.register).toHaveLength(1);
  });

  it("surfaces a waRegisterPhone failure as a rejected promise and never calls subscribeWabaApp", async () => {
    const { client, calls } = mockClient({
      waRegisterPhone: async () => {
        throw new Error("graph_error: register failed");
      },
    });

    await expect(
      completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "P" }),
    ).rejects.toThrow("graph_error: register failed");

    expect(calls.subscribe).toHaveLength(0);
  });

  it("rejects when phoneNumberId is blank", async () => {
    const { client } = mockClient();
    await expect(
      completeWhatsAppConnect(client, { code: "C", wabaId: "W", phoneNumberId: "  " }),
    ).rejects.toThrow(/required/);
  });
});
