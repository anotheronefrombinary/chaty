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

  it("trusts a MetaGraphError's message verbatim as metadata.error (it is contractually secret-free)", async () => {
    const failure = new MetaGraphError("Error validating access token: Session has expired", { code: 190 });
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      failOn: { method: "subscribePageApp", error: failure },
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("failed");
    expect(rows[0]!.metadata["error"]).toBe("Error validating access token: Session has expired");
  });

  it("(Important) narrows a non-MetaGraphError subscribePageApp failure to a fixed reason code — never echoes the raw Error#message", async () => {
    // A raw network/fetch failure can carry the request URL, and
    // exchangeCode/getLongLivedToken put client_secret/code in that URL by
    // Graph's own design — metadata is persisted UNENCRYPTED, so this must
    // never flow into metadata.error verbatim.
    const leaky = new Error(
      "fetch failed: https://graph.facebook.com/v21.0/oauth/access_token?client_secret=SUPER_SECRET&code=abc",
    );
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      subscribePageApp: async () => {
        throw leaky;
      },
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("failed");
    expect(rows[0]!.metadata["error"]).toBe("connect_failed");
    expect(String(rows[0]!.metadata["error"])).not.toContain("SUPER_SECRET");
  });

  it("(Critical) isolates a getPageInstagram probe failure: the Page still yields exactly ONE active messenger row, no duplicate (platform, externalRef) pair, and the other Page is unaffected", async () => {
    const probeFailure = new MetaGraphError("mock: getPageInstagram rejected for this Page", { code: 1 });
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [
        { pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" },
        { pageId: "page-2", name: "Acme Outlet", pageAccessToken: "page-token-2" },
      ],
      // page-1's probe is the FIRST getPageInstagram call, so the mock's
      // one-shot failOn fires there; page-2's probe (second call) falls
      // through to this override and succeeds.
      getPageInstagram: async (pageId) => (pageId === "page-2" ? { igId: "ig-2" } : null),
      failOn: { method: "getPageInstagram", error: probeFailure },
    });

    const rows: ConnectedEndpoint[] = await completeMetaConnect(client, {
      code: "signup-code",
      platformGroup: "meta",
    });

    // (a) page-1 still yields exactly ONE messenger endpoint, status "active"
    // — the probe failure must NOT have pushed a second (messenger, page-1)
    // row, and must NOT have downgraded the existing one to "failed".
    const page1Messenger = rows.filter((r) => r.platform === "messenger" && r.externalRef === "page-1");
    expect(page1Messenger).toHaveLength(1);
    expect(page1Messenger[0]!.status).toBe("active");
    // No instagram row for page-1 (the probe never resolved an igId).
    expect(rows.some((r) => r.platform === "instagram" && r.metadata["pageId"] === "page-1")).toBe(false);

    // (b) no duplicate (platform, externalRef) pair anywhere in the array —
    // this is exactly the key upsertChannelConnection upserts on, so a
    // duplicate here is what would silently overwrite the active row.
    const keys = rows.map((r) => `${r.platform}:${r.externalRef}`);
    expect(new Set(keys).size).toBe(keys.length);

    // (c) page-2 is completely unaffected: both its messenger and instagram
    // rows are present and active.
    const page2Messenger = rows.find((r) => r.platform === "messenger" && r.externalRef === "page-2");
    const page2Instagram = rows.find((r) => r.platform === "instagram" && r.externalRef === "ig-2");
    expect(page2Messenger?.status).toBe("active");
    expect(page2Instagram?.status).toBe("active");

    expect(rows).toHaveLength(3);
    // subscribePageApp (C12) still ran for BOTH pages regardless of the IG probe outcome.
    expect(client.calls.filter((c) => c.method === "subscribePageApp")).toHaveLength(2);
  });

  it("(Minor) hoists a single subscribedAt per Page — the messenger and instagram rows for the same Page carry an identical timestamp", async () => {
    const client = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "page-1", name: "Acme Shop", pageAccessToken: "page-token-1" }],
      getPageInstagram: async () => ({ igId: "ig-1" }),
    });

    const rows = await completeMetaConnect(client, { code: "signup-code", platformGroup: "meta" });

    const messenger = rows.find((r) => r.platform === "messenger")!;
    const instagram = rows.find((r) => r.platform === "instagram")!;
    expect(messenger.metadata["subscribedAt"]).toBe(instagram.metadata["subscribedAt"]);
  });
});
