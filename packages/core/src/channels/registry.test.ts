/**
 * Pure tests for the ChannelAdapter registry + MockChannelAdapter (§11.1). No DB.
 */
import { describe, expect, it } from "vitest";
import { ChannelAdapterRegistry } from "./registry";
import { MockChannelAdapter } from "./mock-adapter";
import type { ChannelConnection } from "./types";

const conn: ChannelConnection = {
  id: "conn-1",
  tenantId: "t-1",
  platform: "telegram",
  externalRef: "mybot",
  status: "active",
  credentials: { botToken: "x" },
};

describe("ChannelAdapterRegistry", () => {
  it("registers, looks up, and reports platforms", () => {
    const reg = new ChannelAdapterRegistry();
    expect(reg.has("telegram")).toBe(false);
    expect(reg.get("telegram")).toBeUndefined();

    const tg = reg.register(new MockChannelAdapter({ platform: "telegram" }));
    const wa = reg.register(new MockChannelAdapter({ platform: "whatsapp" }));
    expect(reg.get("telegram")).toBe(tg);
    expect(reg.has("whatsapp")).toBe(true);
    expect(reg.platforms().sort()).toEqual(["telegram", "whatsapp"]);
  });

  it("replaces an adapter on re-register", () => {
    const reg = new ChannelAdapterRegistry();
    const a = reg.register(new MockChannelAdapter({ platform: "telegram" }));
    const b = reg.register(new MockChannelAdapter({ platform: "telegram" }));
    expect(a).not.toBe(b);
    expect(reg.get("telegram")).toBe(b);
  });
});

describe("MockChannelAdapter", () => {
  const adapter = new MockChannelAdapter({ platform: "telegram", secret: "s3cr3t" });

  it("verifies a POST by shared secret", () => {
    expect(
      adapter.verifyWebhook({ method: "POST", headers: { "x-mock-secret": "s3cr3t" }, rawBody: "{}", query: {}, connection: conn }),
    ).toEqual({ ok: true });
    expect(
      adapter.verifyWebhook({ method: "POST", headers: { "x-mock-secret": "nope" }, rawBody: "{}", query: {}, connection: conn }).ok,
    ).toBe(false);
  });

  it("echoes a GET challenge (Meta-style handshake)", () => {
    expect(
      adapter.verifyWebhook({ method: "GET", headers: {}, rawBody: "", query: { challenge: "abc" }, connection: conn }),
    ).toEqual({ ok: true, challengeResponse: "abc" });
  });

  it("normalizes a {from,text} body and ignores junk", () => {
    expect(adapter.parseInbound({ from: "u9", text: "hi", name: "Bob" })).toEqual([
      { externalUserId: "u9", text: "hi", displayName: "Bob" },
    ]);
    expect(adapter.parseInbound({ nope: true })).toEqual([]);
    expect(adapter.parseInbound(null)).toEqual([]);
  });

  it("records sends and can be made to fail", async () => {
    const ok = new MockChannelAdapter();
    const r = await ok.sendMessage(conn, "u9", "hello");
    expect(r.ok).toBe(true);
    expect(ok.sent).toEqual([{ connectionId: "conn-1", externalUserId: "u9", text: "hello" }]);

    const bad = new MockChannelAdapter({ failSendWith: "boom" });
    expect(await bad.sendMessage(conn, "u9", "x")).toEqual({ ok: false, error: "boom" });
    expect(bad.sent).toEqual([]);
  });
});
