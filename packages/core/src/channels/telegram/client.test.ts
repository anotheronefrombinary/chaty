/**
 * HttpTelegramBotClient transport tests (§11.1) — pure, with an injected fake
 * `fetch`. Asserts the per-connection token lands in the URL path, each Bot API
 * method maps its request/response correctly, and a non-ok Telegram response or
 * a thrown fetch both resolve to `{ ok:false }` (never a throw).
 */
import { describe, expect, it } from "vitest";
import { HttpTelegramBotClient } from "./client";
import type { FetchLike } from "../../notify/telegram";

const TOKEN = "111:AAtoken";

function fakeFetch(handler: (url: string, body: unknown) => { status?: number; json: unknown }) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const impl: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const { status = 200, json } = handler(url, body);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(json) };
  };
  return { impl, calls };
}

describe("HttpTelegramBotClient", () => {
  it("getMe returns the bot username", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { ok: true, result: { id: 5, username: "acme_bot" } } }));
    const client = new HttpTelegramBotClient({ token: TOKEN, fetchImpl: impl });
    const res = await client.getMe();
    expect(res).toEqual({ ok: true, id: 5, username: "acme_bot" });
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/getMe`);
  });

  it("setWebhook sends url + secret_token + allowed_updates", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { ok: true, result: true } }));
    const client = new HttpTelegramBotClient({ token: TOKEN, fetchImpl: impl });
    const res = await client.setWebhook({ url: "https://chaty.ge/webhooks/telegram/c1", secretToken: "sek", dropPendingUpdates: true });
    expect(res).toEqual({ ok: true });
    expect(calls[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/setWebhook`);
    expect(calls[0]!.body).toEqual({
      url: "https://chaty.ge/webhooks/telegram/c1",
      secret_token: "sek",
      allowed_updates: ["message"],
      drop_pending_updates: true,
    });
  });

  it("sendMessage posts chat_id + text and returns the message id", async () => {
    const { impl, calls } = fakeFetch(() => ({ json: { ok: true, result: { message_id: 900 } } }));
    const client = new HttpTelegramBotClient({ token: TOKEN, fetchImpl: impl });
    const res = await client.sendMessage(555, "hello");
    expect(res).toEqual({ ok: true, messageId: 900 });
    const body = calls[0]!.body as Record<string, unknown>;
    expect(body.chat_id).toBe(555);
    expect(body.text).toBe("hello");
  });

  it("maps a non-ok Telegram response to an error", async () => {
    const { impl } = fakeFetch(() => ({ json: { ok: false, description: "chat not found" } }));
    const client = new HttpTelegramBotClient({ token: TOKEN, fetchImpl: impl });
    expect(await client.sendMessage(1, "x")).toEqual({ ok: false, error: "chat not found" });
  });

  it("maps an HTTP 4xx to an error", async () => {
    const { impl } = fakeFetch(() => ({ status: 401, json: { ok: false, description: "Unauthorized" } }));
    const client = new HttpTelegramBotClient({ token: TOKEN, fetchImpl: impl });
    expect(await client.getMe()).toEqual({ ok: false, error: "Unauthorized" });
  });

  it("never throws when fetch rejects", async () => {
    const impl: FetchLike = async () => {
      throw new Error("network down");
    };
    const client = new HttpTelegramBotClient({ token: TOKEN, fetchImpl: impl });
    expect(await client.sendMessage(1, "x")).toEqual({ ok: false, error: "network down" });
  });
});
