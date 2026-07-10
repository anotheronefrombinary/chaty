/**
 * Notifier + client tests (SPEC §11.3 / §14.4) — the credential-gated Telegram
 * bot + Google Sheets transports, exercised with a FAKE fetch so no live creds
 * are needed. Proves: no-op-without-creds (the key deliverable), correct Bot API
 * / Sheets request shapes, callback-data codec, and status-contextual keyboards.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  HttpSheetsApi,
  HttpTelegramApi,
  SheetsNotifier,
  TelegramNotifier,
  encodeOrderCallback,
  findStatusCell,
  orderActionKeyboard,
  parseOrderCallback,
  resolveSheetsApi,
  resolveTelegramApi,
  sheetsServiceAccountEmail,
  telegramBotToken,
  type FetchLike,
  type NotifyLogRecord,
  type SheetsApi,
  type TelegramApi,
} from "./index";

const ORDER_ID = "550e8400-e29b-41d4-a716-446655440000";

/** Collect the structured no-op log lines a notifier emits. */
function sink() {
  const records: NotifyLogRecord[] = [];
  return { records, log: (r: NotifyLogRecord) => records.push(r) };
}

// ---------------------------------------------------------------------------
// callback_data codec
// ---------------------------------------------------------------------------

describe("callback_data codec", () => {
  it("round-trips {action, orderId} within 64 bytes", () => {
    const data = encodeOrderCallback("cf", ORDER_ID);
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    const parsed = parseOrderCallback(data);
    expect(parsed).toEqual({ action: "cf", toStatus: "confirmed", orderId: ORDER_ID });
  });

  it("rejects malformed data (bad action, non-uuid, empty) — fail closed", () => {
    expect(parseOrderCallback(undefined)).toBeNull();
    expect(parseOrderCallback("")).toBeNull();
    expect(parseOrderCallback("zz:" + ORDER_ID)).toBeNull();
    expect(parseOrderCallback("cf:not-a-uuid")).toBeNull();
    expect(parseOrderCallback(ORDER_ID)).toBeNull();
  });

  it("maps each action to the right target status", () => {
    expect(parseOrderCallback(encodeOrderCallback("sh", ORDER_ID))?.toStatus).toBe("shipped");
    expect(parseOrderCallback(encodeOrderCallback("cx", ORDER_ID))?.toStatus).toBe("cancelled");
    expect(parseOrderCallback(encodeOrderCallback("co", ORDER_ID))?.toStatus).toBe("completed");
  });
});

describe("orderActionKeyboard", () => {
  it("shows Confirm+Cancel on new, ship+cancel on confirmed, none on terminal", () => {
    expect(orderActionKeyboard(ORDER_ID, "new")!.inline_keyboard[0]).toHaveLength(2);
    expect(orderActionKeyboard(ORDER_ID, "confirmed")!.inline_keyboard[0]).toHaveLength(2);
    expect(orderActionKeyboard(ORDER_ID, "shipped")!.inline_keyboard[0]).toHaveLength(1);
    expect(orderActionKeyboard(ORDER_ID, "completed")).toBeUndefined();
    expect(orderActionKeyboard(ORDER_ID, "cancelled")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// TelegramNotifier — no-op without creds, real dispatch with a fake client
// ---------------------------------------------------------------------------

function fakeTelegram() {
  const calls: { method: string; params: unknown }[] = [];
  const api: TelegramApi = {
    async sendMessage(params) {
      calls.push({ method: "sendMessage", params });
      return { ok: true, messageId: 1 };
    },
    async answerCallbackQuery(params) {
      calls.push({ method: "answerCallbackQuery", params });
      return { ok: true };
    },
    async editMessageReplyMarkup(params) {
      calls.push({ method: "editMessageReplyMarkup", params });
      return { ok: true };
    },
  };
  return { api, calls };
}

describe("TelegramNotifier", () => {
  it("no-ops with a loud log line when the bot client is null (no token)", async () => {
    const { records, log } = sink();
    const n = new TelegramNotifier(null, { chatId: -100123 }, log);
    await n.newOrder({ tenantId: "t", orderId: ORDER_ID, total: "42.00", currency: "GEL", deepLink: "https://x/y" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ channel: "telegram", delivered: false, configured: false });
  });

  it("sends a new-order message with action buttons + admin link", async () => {
    const { api, calls } = fakeTelegram();
    const n = new TelegramNotifier(api, { chatId: -100123, messageThreadId: 7 });
    await n.newOrder({ tenantId: "t", orderId: ORDER_ID, total: "42.00", currency: "GEL", deepLink: "https://x/y" });
    expect(calls).toHaveLength(1);
    const p = calls[0]!.params as {
      chatId: number;
      messageThreadId?: number;
      text: string;
      replyMarkup: { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };
    };
    expect(p.chatId).toBe(-100123);
    expect(p.messageThreadId).toBe(7);
    expect(p.text).toContain("New order");
    // action row carries Confirm callback + a final Open-in-admin url row
    const flat = p.replyMarkup.inline_keyboard.flat();
    expect(flat.some((b) => b.callback_data === encodeOrderCallback("cf", ORDER_ID))).toBe(true);
    expect(flat.some((b) => b.url === "https://x/y")).toBe(true);
  });

  it("handoff carries the deep-link as a url button", async () => {
    const { api, calls } = fakeTelegram();
    const n = new TelegramNotifier(api, { chatId: 555 });
    await n.handoff({
      tenantId: "t",
      conversationId: "c",
      reason: "angry",
      lastLines: ["customer: help"],
      deepLink: "https://admin/conv/c",
    });
    const p = calls[0]!.params as { replyMarkup: { inline_keyboard: { url?: string }[][] } };
    expect(p.replyMarkup.inline_keyboard.flat()[0]!.url).toBe("https://admin/conv/c");
  });

  it("orderStatusChanged posts a transition line", async () => {
    const { api, calls } = fakeTelegram();
    const n = new TelegramNotifier(api, { chatId: 555 });
    await n.orderStatusChanged({
      orderId: ORDER_ID,
      fromStatus: "new",
      toStatus: "confirmed",
      total: "42.00",
      currency: "GEL",
      byLabel: "owner",
      deepLink: "https://x",
    });
    const p = calls[0]!.params as { text: string };
    expect(p.text).toContain("new → confirmed");
    expect(p.text).toContain("owner");
  });
});

// ---------------------------------------------------------------------------
// HttpTelegramApi — request shape via injected fetch
// ---------------------------------------------------------------------------

describe("HttpTelegramApi", () => {
  it("POSTs JSON to /bot<token>/sendMessage and parses ok+message_id", async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      expect(url).toBe("https://api.telegram.org/bot123:ABC/sendMessage");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toMatchObject({ chat_id: 9, text: "hi" });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: 42 } }) };
    });
    const api = new HttpTelegramApi({ token: "123:ABC", fetchImpl });
    const res = await api.sendMessage({ chatId: 9, text: "hi" });
    expect(res).toEqual({ ok: true, messageId: 42 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("returns ok:false (never throws) on a Bot API error body", async () => {
    const fetchImpl: FetchLike = async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ ok: false, description: "bot was blocked" }),
    });
    const api = new HttpTelegramApi({ token: "t", fetchImpl });
    const res = await api.answerCallbackQuery({ callbackQueryId: "q", text: "no" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("blocked");
  });
});

// ---------------------------------------------------------------------------
// resolvers — credential gating
// ---------------------------------------------------------------------------

describe("credential gating", () => {
  it("resolveTelegramApi is null without a token, real with one", () => {
    expect(resolveTelegramApi({})).toBeNull();
    expect(resolveTelegramApi({ TELEGRAM_BOT_TOKEN: "  " })).toBeNull();
    expect(telegramBotToken({ TELEGRAM_BOT_TOKEN: "123:ABC" })).toBe("123:ABC");
    expect(resolveTelegramApi({ TELEGRAM_BOT_TOKEN: "123:ABC" })).toBeInstanceOf(HttpTelegramApi);
  });

  it("resolveSheetsApi is null without a service account", () => {
    expect(resolveSheetsApi({})).toBeNull();
    expect(resolveSheetsApi({ GOOGLE_SA_JSON: "not-json" })).toBeNull();
    expect(resolveSheetsApi({ GOOGLE_SA_JSON: JSON.stringify({ client_email: "" }) })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Sheets — service-account JWT flow + append/update via injected fetch
// ---------------------------------------------------------------------------

function fakeServiceAccountEnv(): { env: Record<string, string>; email: string } {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const email = "chaty-bot@proj.iam.gserviceaccount.com";
  return {
    email,
    env: { GOOGLE_SA_JSON: JSON.stringify({ client_email: email, private_key: privateKey }) },
  };
}

describe("SheetsNotifier + HttpSheetsApi", () => {
  it("exposes the service-account email to share the sheet with", () => {
    const { env, email } = fakeServiceAccountEnv();
    expect(sheetsServiceAccountEmail(env)).toBe(email);
    expect(sheetsServiceAccountEmail({})).toBeUndefined();
  });

  it("no-ops with a loud log when GOOGLE_SA_JSON is unset", async () => {
    const { records, log } = sink();
    const n = new SheetsNotifier(null, { spreadsheetId: "sheet1" }, log);
    await n.appendOrder({
      orderId: ORDER_ID,
      createdAt: "2026-07-10",
      status: "new",
      total: "42.00",
      currency: "GEL",
      customer: "A",
      phone: "",
      items: "1x Widget",
    });
    expect(records[0]).toMatchObject({ channel: "sheets", delivered: false, configured: false });
  });

  it("signs a JWT, exchanges it for a token, then appends a row", async () => {
    const { env } = fakeServiceAccountEnv();
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push(url);
      if (url === "https://oauth2.googleapis.com/token") {
        expect(init.body).toContain("assertion=");
        expect(init.body).toContain("grant_type=urn");
        return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: "tok", expires_in: 3600 }) };
      }
      // append endpoint
      expect(url).toContain("/values/");
      expect(url).toContain(":append");
      expect(JSON.parse(init.body)).toMatchObject({ values: [["a", "b"]] });
      expect(init.headers.authorization).toBe("Bearer tok");
      return { ok: true, status: 200, text: async () => JSON.stringify({ updates: { updatedRange: "Orders!A2:H2" } }) };
    };
    const api = resolveSheetsApi(env, fetchImpl)!;
    expect(api).toBeInstanceOf(HttpSheetsApi);
    const res = await api.appendRow("sheet1", "Orders", ["a", "b"]);
    expect(res).toEqual({ ok: true, updatedRange: "Orders!A2:H2" });
    expect(seen[0]).toBe("https://oauth2.googleapis.com/token"); // token first
  });

  it("findStatusCell locates the order row by column A", async () => {
    const api: SheetsApi = {
      async readValues() {
        return { ok: true, values: [["Order ID"], ["other-id"], [ORDER_ID]] };
      },
      async appendRow() {
        return { ok: true };
      },
      async updateValues() {
        return { ok: true };
      },
    };
    const cell = await findStatusCell(api, "s", "Orders", ORDER_ID);
    expect(cell).toBe("Orders!C3"); // 0-based index 2 → row 3
    expect(await findStatusCell(api, "s", "Orders", "missing")).toBeNull();
  });
});
