import { describe, expect, it, vi } from "vitest";
import { ensureAnonToken, remintAnonToken, tokenKey, type TokenStore } from "../src/app/token";

function memStore(seed?: Record<string, string>): TokenStore {
  const m = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    get: (k) => m.get(k) ?? null,
    set: (k, v) => void m.set(k, v),
    remove: (k) => void m.delete(k),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const KEY = "pk_test";
const K = tokenKey(KEY);

describe("ensureAnonToken", () => {
  it("mints a fresh token (no anonToken in body) and persists it when none is stored", async () => {
    const store = memStore();
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ anonToken: "fresh" }));
    const token = await ensureAnonToken({ fetchFn: fetchFn as unknown as typeof fetch, baseUrl: "", publicKey: KEY, store });
    expect(token).toBe("fresh");
    expect(store.get(K)).toBe("fresh");
    const body = JSON.parse((fetchFn.mock.calls[0]?.[1] as RequestInit).body as string);
    expect(body).toEqual({ publicKey: KEY });
  });

  it("returns the stored token without a network call", async () => {
    const store = memStore({ [K]: "old" });
    const fetchFn = vi.fn();
    const token = await ensureAnonToken({ fetchFn: fetchFn as unknown as typeof fetch, baseUrl: "", publicKey: KEY, store });
    expect(token).toBe("old");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("remintAnonToken", () => {
  it("renews with the stored token (preserving anonId server-side), then persists", async () => {
    const store = memStore({ [K]: "old" });
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      expect(body).toEqual({ publicKey: KEY, anonToken: "old" });
      return jsonResponse({ anonToken: "renewed" });
    });
    const token = await remintAnonToken({ fetchFn: fetchFn as unknown as typeof fetch, baseUrl: "", publicKey: KEY, store });
    expect(token).toBe("renewed");
    expect(store.get(K)).toBe("renewed");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("falls back to a fresh mint when renewal is rejected", async () => {
    const store = memStore({ [K]: "old" });
    const calls: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      calls.push(body);
      if (body["anonToken"]) return jsonResponse({ error: "bad_token" }, 401); // renewal fails
      return jsonResponse({ anonToken: "newfresh" }); // fresh mint
    });
    const token = await remintAnonToken({ fetchFn: fetchFn as unknown as typeof fetch, baseUrl: "", publicKey: KEY, store });
    expect(token).toBe("newfresh");
    expect(store.get(K)).toBe("newfresh");
    expect(calls).toEqual([{ publicKey: KEY, anonToken: "old" }, { publicKey: KEY }]);
  });

  it("gives up and clears the dead token when the server refuses both", async () => {
    const store = memStore({ [K]: "old" });
    const fetchFn = vi.fn(async () => jsonResponse({ error: "turnstile_failed" }, 403));
    const token = await remintAnonToken({ fetchFn: fetchFn as unknown as typeof fetch, baseUrl: "", publicKey: KEY, store });
    expect(token).toBeNull();
    expect(store.get(K)).toBeNull();
  });
});
