/**
 * HttpMetaGraphClient transport tests (SP1 §10, docs/superpowers/specs/
 * 2026-07-27-meta-whatsapp-sp1-connect-design.md) — pure, with an injected
 * fake fetch, no network. Asserts URL/verb/body construction for every Graph
 * call, that a caller-supplied token always rides the Authorization header
 * (never the URL, never logged), and that a Graph error envelope / non-2xx /
 * network failure maps to a thrown MetaGraphError whose message never
 * contains the token. Also exercises MockMetaGraphClient, the recording
 * double later tasks (meta-connect.ts, whatsapp/signup.ts, token-refresh.ts)
 * build their own unit tests against.
 */
import { describe, expect, it } from "vitest";
import { HttpMetaGraphClient, MetaGraphError, MockMetaGraphClient, type MetaFetchLike } from "./meta-graph";

const APP_ID = "1234567890";
const APP_SECRET = "app-secret-shh";
const VERSION = "v21.0";

function fakeFetch(
  handler: (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ) => { status?: number; json: unknown },
) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const impl: MetaFetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    const { status = 200, json } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
  };
  return { impl, calls };
}

function client(fetchImpl: MetaFetchLike) {
  return new HttpMetaGraphClient({ appId: APP_ID, appSecret: APP_SECRET, graphVersion: VERSION, fetchImpl });
}

describe("HttpMetaGraphClient", () => {
  it("exchangeCode GETs /oauth/access_token with client_id/client_secret/code", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { access_token: "USER_TOKEN", token_type: "bearer", expires_in: 5183944 } }));
    const res = await client(impl).exchangeCode("SHORT_CODE");
    expect(res).toEqual({ accessToken: "USER_TOKEN", expiresInSec: 5183944 });
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toContain(`/${VERSION}/oauth/access_token`);
    expect(calls[0]!.url).toContain(`client_id=${APP_ID}`);
    expect(calls[0]!.url).toContain("client_secret=app-secret-shh");
    expect(calls[0]!.url).toContain("code=SHORT_CODE");
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it("getLongLivedToken GETs /oauth/access_token with grant_type=fb_exchange_token", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { access_token: "LONG_TOKEN", expires_in: 5183944 } }));
    const res = await client(impl).getLongLivedToken("SHORT_TOKEN");
    expect(res).toEqual({ accessToken: "LONG_TOKEN", expiresInSec: 5183944 });
    expect(calls[0]!.url).toContain("grant_type=fb_exchange_token");
    expect(calls[0]!.url).toContain("fb_exchange_token=SHORT_TOKEN");
  });

  it("listManagedPages GETs /me/accounts with Authorization: Bearer and maps pages", async () => {
    const { impl, calls } = fakeFetch(() => ({
      json: { data: [{ id: "PAGE_1", name: "Acme Shop", access_token: "PAGE_TOKEN_1" }] },
    }));
    const res = await client(impl).listManagedPages("USER_TOKEN");
    expect(res).toEqual([{ pageId: "PAGE_1", name: "Acme Shop", pageAccessToken: "PAGE_TOKEN_1" }]);
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/me/accounts`);
    expect(calls[0]!.headers.authorization).toBe("Bearer USER_TOKEN");
    expect(calls[0]!.url).not.toContain("USER_TOKEN"); // token never in the URL
  });

  it("getPageInstagram GETs the page with fields=instagram_business_account", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { instagram_business_account: { id: "IG_1" } } }));
    const res = await client(impl).getPageInstagram("PAGE_1", "PAGE_TOKEN_1");
    expect(res).toEqual({ igId: "IG_1" });
    expect(calls[0]!.url).toContain("/PAGE_1?");
    expect(calls[0]!.url).toContain("fields=instagram_business_account");
    expect(calls[0]!.headers.authorization).toBe("Bearer PAGE_TOKEN_1");
  });

  it("getPageInstagram returns null when the page has no linked IG account", async () => {
    const { impl } = fakeFetch(() => ({ json: {} }));
    const res = await client(impl).getPageInstagram("PAGE_1", "PAGE_TOKEN_1");
    expect(res).toBeNull();
  });

  it("subscribePageApp POSTs /{pageId}/subscribed_apps with the full messaging field list (C12) and Authorization: Bearer", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).subscribePageApp("PAGE_1", "PAGE_TOKEN_1");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(
      `https://graph.facebook.com/${VERSION}/PAGE_1/subscribed_apps?subscribed_fields=messages%2Cmessaging_postbacks%2Cmessaging_optins%2Cmessage_deliveries%2Cmessage_reads`,
    );
    expect(calls[0]!.headers.authorization).toBe("Bearer PAGE_TOKEN_1");
  });

  it("unsubscribePageApp DELETEs /{pageId}/subscribed_apps", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).unsubscribePageApp("PAGE_1", "PAGE_TOKEN_1");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/PAGE_1/subscribed_apps`);
    expect(calls[0]!.headers.authorization).toBe("Bearer PAGE_TOKEN_1");
  });

  it("waRegisterPhone POSTs /{phoneNumberId}/register with the pin body", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).waRegisterPhone("106540352242922", "WA_TOKEN", "246813");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/106540352242922/register`);
    expect(calls[0]!.headers.authorization).toBe("Bearer WA_TOKEN");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ messaging_product: "whatsapp", pin: "246813" });
  });

  it("subscribeWabaApp POSTs /{wabaId}/subscribed_apps?subscribed_fields=messages (C12) with Authorization: Bearer", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).subscribeWabaApp("WABA_1", "WA_TOKEN");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/WABA_1/subscribed_apps?subscribed_fields=messages`);
    expect(calls[0]!.headers.authorization).toBe("Bearer WA_TOKEN");
  });

  it("unsubscribeWabaApp DELETEs /{wabaId}/subscribed_apps", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { success: true } }));
    await client(impl).unsubscribeWabaApp("WABA_1", "WA_TOKEN");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url).toBe(`https://graph.facebook.com/${VERSION}/WABA_1/subscribed_apps`);
  });

  it("throws MetaGraphError with the Graph error message + code, never the token, on a Graph error envelope", async () => {
    const { impl } = fakeFetch(() => ({
      status: 400,
      json: { error: { message: "Invalid OAuth access token", code: 190, error_subcode: 463 } },
    }));
    const err = await client(impl).listManagedPages("USER_TOKEN_SECRET").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect((err as MetaGraphError).code).toBe(190);
    expect((err as MetaGraphError).subcode).toBe(463);
    expect((err as MetaGraphError).message).toContain("Invalid OAuth access token");
    expect((err as MetaGraphError).message).not.toContain("USER_TOKEN_SECRET");
  });

  it("throws MetaGraphError when the Graph response reports success:false", async () => {
    const { impl } = fakeFetch(() => ({ json: { success: false } }));
    const err = await client(impl).subscribePageApp("PAGE_1", "PAGE_TOKEN_1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
  });

  it("wraps a network failure (thrown fetch) in MetaGraphError, never the token", async () => {
    const impl: MetaFetchLike = async () => {
      throw new Error("getaddrinfo ENOTFOUND graph.facebook.com");
    };
    const err = await client(impl).subscribeWabaApp("WABA_1", "SECRET_TOKEN").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect((err as MetaGraphError).message).not.toContain("SECRET_TOKEN");
  });

  it("throws MetaGraphError (not a JSON parse error) when a non-2xx response body is HTML, not JSON", async () => {
    // e.g. a Cloudflare/Meta-outage HTML error page instead of a Graph JSON envelope.
    const impl: MetaFetchLike = async () => ({
      ok: false,
      status: 502,
      text: async () => "<html>502 Bad Gateway</html>",
    });
    const err = await client(impl).listManagedPages("USER_TOKEN_SECRET").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect((err as MetaGraphError).message).toBe("HTTP 502");
    expect((err as MetaGraphError).code).toBeUndefined();
    expect((err as MetaGraphError).subcode).toBeUndefined();
    expect((err as MetaGraphError).message).not.toContain("USER_TOKEN_SECRET");
  });

  it("throws MetaGraphError (not a JSON parse error) when a non-2xx response body is empty", async () => {
    const impl: MetaFetchLike = async () => ({
      ok: false,
      status: 500,
      text: async () => "",
    });
    const err = await client(impl).subscribeWabaApp("WABA_1", "SECRET_TOKEN").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect((err as MetaGraphError).message).toBe("HTTP 500");
    expect((err as MetaGraphError).code).toBeUndefined();
    expect((err as MetaGraphError).subcode).toBeUndefined();
    expect((err as MetaGraphError).message).not.toContain("SECRET_TOKEN");
  });

  it("throws a clear error when app id/secret are not configured (no network call)", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: {} }));
    const bare = new HttpMetaGraphClient({ fetchImpl: impl, graphVersion: VERSION, env: {} });
    const err = await bare.exchangeCode("CODE").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(calls).toHaveLength(0);
  });
});

describe("MockMetaGraphClient (C2 — constructed as new MockMetaGraphClient(overrides?))", () => {
  it("uses overridden methods and records every call for later-task tests", async () => {
    const mock = new MockMetaGraphClient({
      listManagedPages: async () => [{ pageId: "PAGE_1", name: "Acme", pageAccessToken: "PT_1" }],
      getPageInstagram: async (pageId) => (pageId === "PAGE_1" ? { igId: "IG_1" } : null),
    });

    const exchanged = await mock.exchangeCode("CODE");
    const longLived = await mock.getLongLivedToken(exchanged.accessToken);
    const pages = await mock.listManagedPages(longLived.accessToken);
    const ig = await mock.getPageInstagram("PAGE_1", pages[0]!.pageAccessToken);
    await mock.subscribePageApp("PAGE_1", pages[0]!.pageAccessToken);

    expect(pages).toEqual([{ pageId: "PAGE_1", name: "Acme", pageAccessToken: "PT_1" }]);
    expect(ig).toEqual({ igId: "IG_1" });
    expect(mock.calls.map((c) => c.method)).toEqual([
      "exchangeCode",
      "getLongLivedToken",
      "listManagedPages",
      "getPageInstagram",
      "subscribePageApp",
    ]);
  });

  it("falls back to safe defaults (empty pages, no linked IG, no-op subscribe) when unconfigured", async () => {
    const mock = new MockMetaGraphClient();
    await expect(mock.listManagedPages("token")).resolves.toEqual([]);
    await expect(mock.getPageInstagram("PAGE_1", "token")).resolves.toBeNull();
    await expect(mock.subscribePageApp("PAGE_1", "token")).resolves.toBeUndefined();
    expect(mock.calls.map((c) => c.method)).toEqual(["listManagedPages", "getPageInstagram", "subscribePageApp"]);
  });

  it("failOn fires ONCE for the targeted method, then a later call to that same method proceeds normally", async () => {
    const err = new MetaGraphError("mock failure: subscribePageApp");
    const mock = new MockMetaGraphClient({ failOn: { method: "subscribePageApp", error: err } });

    await expect(mock.subscribePageApp("PAGE_1", "PT_1")).rejects.toBe(err);
    await expect(mock.subscribePageApp("PAGE_2", "PT_2")).resolves.toBeUndefined();
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls.map((c) => c.args)).toEqual([
      ["PAGE_1", "PT_1"],
      ["PAGE_2", "PT_2"],
    ]);
  });
});
