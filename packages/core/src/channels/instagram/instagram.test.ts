/**
 * Instagram DM adapter tests (§11.1) — focused on the routing distinction: the
 * shared Meta app delivers messenger events under object "page" and IG DMs under
 * object "instagram", and each adapter must consume only its own. Also asserts
 * IG parsing + send (via a mock Graph client). No DB, no network.
 */
import { describe, expect, it } from "vitest";
import type { ChannelConnection } from "../types";
import { MetaChannelAdapter, type MetaGraphClient, type MetaSendArgs } from "../messenger/meta";
import { instagramAdapter } from "./index";
import { messengerAdapter } from "../messenger/index";

function recordingClient(): { client: MetaGraphClient; sent: MetaSendArgs[] } {
  const sent: MetaSendArgs[] = [];
  return { sent, client: { async sendText(a) { sent.push(a); return { ok: true, externalMessageId: "x" }; } } };
}

/** An Instagram DM webhook body (object "instagram", entry keyed by IG account id). */
function igBody(text = "is this in stock?") {
  return {
    object: "instagram",
    entry: [
      {
        id: "IG_1",
        time: 1_700_000_000,
        messaging: [
          {
            sender: { id: "IGSID_1" },
            recipient: { id: "IG_1" },
            timestamp: 1_700_000_000,
            message: { mid: "ig.m.1", text },
          },
        ],
      },
    ],
  };
}

function pageBody() {
  return {
    object: "page",
    entry: [{ id: "PAGE_1", messaging: [{ sender: { id: "PSID_1" }, message: { mid: "m.1", text: "hi" } }] }],
  };
}

describe("Instagram inbound routing (object discrimination)", () => {
  it("the instagram adapter parses an instagram body", () => {
    const [inbound, ...rest] = instagramAdapter.parseInbound(igBody("do you have size M?"));
    expect(rest).toEqual([]);
    expect(inbound).toMatchObject({ externalUserId: "IGSID_1", text: "do you have size M?", externalMessageId: "ig.m.1" });
    expect(instagramAdapter.platform).toBe("instagram");
    expect(instagramAdapter.webhookObject).toBe("instagram");
  });

  it("the instagram adapter ignores a messenger (page) body", () => {
    expect(instagramAdapter.parseInbound(pageBody())).toEqual([]);
  });

  it("the messenger adapter ignores an instagram body", () => {
    expect(messengerAdapter.parseInbound(igBody())).toEqual([]);
  });

  it("groups IG messages by the IG account id (entry id)", () => {
    const entries = instagramAdapter.parseEntries(igBody());
    expect(entries[0]?.pageId).toBe("IG_1");
    expect(entries[0]?.messages).toHaveLength(1);
  });
});

describe("Instagram send", () => {
  const igConn: ChannelConnection = {
    id: "conn-ig",
    tenantId: "tenant-1",
    platform: "instagram",
    externalRef: "IG_1",
    status: "active",
    credentials: { pageId: "PAGE_1", igId: "IG_1", pageAccessToken: "PAGE_TOKEN_IG" },
  };

  it("sends via the Graph client with platform=instagram and the page token", async () => {
    const { client, sent } = recordingClient();
    const adapter = new MetaChannelAdapter({ platform: "instagram", webhookObject: "instagram", client });
    const [inbound] = adapter.parseInbound(igBody());
    const res = await adapter.sendMessage(igConn, inbound!.externalUserId, "Yes, size M is in stock.");
    expect(res.ok).toBe(true);
    expect(sent[0]).toMatchObject({
      pageAccessToken: "PAGE_TOKEN_IG",
      recipientId: "IGSID_1",
      text: "Yes, size M is in stock.",
      platform: "instagram",
    });
  });
});
