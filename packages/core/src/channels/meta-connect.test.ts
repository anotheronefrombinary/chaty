/**
 * completeMetaConnect — pure unit tests against MockMetaGraphClient (Task 3).
 * No DB, no network: all Graph HTTP is behind the injected MetaGraphClient.
 */
import { describe, expect, it } from "vitest";
import type { ConnectedEndpoint } from "./connections";
import { completeMetaConnect } from "./meta-connect";
import { MetaGraphError, MockMetaGraphClient } from "./meta-graph";

describe("completeMetaConnect", () => {
  it("subscribes and emits one messenger row per page (no IG linked)", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [
        { pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" },
        { pageId: "page-2", name: "Acme Outlet", pageAccessToken: "page-token-2" },
      ],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.platform === "messenger")).toBe(true);
    expect(rows.every((r) => r.status === "active")).toBe(true);
    expect(rows.map((r) => r.externalRef)).toEqual(["page-1", "page-2"]);
    expect(rows.map((r) => r.credentials)).toEqual([
      { pageId: "page-1", pageAccessToken: "page-token-1" },
      { pageId: "page-2", pageAccessToken: "page-token-2" },
    ]);

    // subscribed_apps is mandatory for every page, IG-linked or not.
    const subscribeCalls = client.calls.filter((c) => c.method === "subscribePageApp");
    expect(subscribeCalls.map((c) => c.args)).toEqual([
      ["page-1", "page-token-1"],
      ["page-2", "page-token-2"],
    ]);
  });

  it("a page with a linked IG account yields 2 rows sharing the same page token", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      getPageInstagram: async () => ({ igId: "ig-1" }),
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    const messenger = rows.find((r) => r.platform === "messenger")!;
    const instagram = rows.find((r) => r.platform === "instagram")!;
    expect(messenger.externalRef).toBe("page-1");
    expect(instagram.externalRef).toBe("ig-1");
    expect(messenger.credentials).toEqual({ pageId: "page-1", pageAccessToken: "page-token-1" });
    // SAME page token shared by both rows, shaped per-platform (C3).
    expect(instagram.credentials).toEqual({
      pageId: "page-1",
      pageAccessToken: "page-token-1",
      igId: "ig-1",
    });
    expect(client.calls.filter((c) => c.method === "subscribePageApp")).toHaveLength(1); // once per PAGE, not per row
    expect(client.calls.filter((c) => c.method === "getPageInstagram").map((c) => c.args)).toEqual([
      ["page-1", "page-token-1"],
    ]);
  });

  it("a page without a linked IG account yields exactly 1 row", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.platform).toBe("messenger");
  });

  it("always writes expiresAt: null, even when the long-lived exchange reports an expiry (C6 — a Page token does not carry its own)", async () => {
    const client = new MockMetaGraphClient({
      getLongLivedToken: async () => ({ accessToken: "long-lived-xyz", expiresInSec: 3600 }),
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      getPageInstagram: async () => ({ igId: "ig-1" }),
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.expiresAt).toBeNull();
    }
  });

  it("isolates a per-page subscribe failure (C7): the failing Page persists 'failed', the other still persists 'active'", async () => {
    const failure = new MetaGraphError("mock: subscribed_apps rejected for this Page", { code: 200 });
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [
        { pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" },
        { pageId: "page-2", name: "Acme Outlet", pageAccessToken: "page-token-2" },
      ],
      failOn: { method: "subscribePageApp", error: failure },
    });

    const rows: ConnectedEndpoint[] = await completeMetaConnect(client, {
      code: "signup-code",
      platformGroup: "meta",
    });

    expect(rows).toHaveLength(2);
    const failed = rows.find((r) => r.externalRef === "page-1")!;
    const active = rows.find((r) => r.externalRef === "page-2")!;
    expect(failed.status).toBe("failed");
    expect(typeof failed.metadata["error"]).toBe("string");
    expect(active.status).toBe("active");
    // Both Pages' subscribePageApp were attempted — the mock's one-shot failOn
    // only intercepts the FIRST call, proving the loop did not abort after
    // page-1's failure (the whole point of C7).
    expect(client.calls.filter((c) => c.method === "subscribePageApp")).toHaveLength(2);
  });
});
