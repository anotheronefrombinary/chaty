/**
 * @chaty/core/notify — the Notifier port (SPEC §14.4 handoff & alert routing,
 * §5.5 low-credit alerts, §11.3 new-order alerts).
 *
 * A Notifier dispatches owner-facing events. The chat handler injects one so the
 * agent's request_human_handoff tool and the zero-balance reservation path can
 * fire real notifications without the domain/agent layers knowing HOW they are
 * delivered (email vs Telegram vs log).
 *
 * v1 default: LoggingNotifier — structured JSON to the process log. EmailNotifier
 * stays a STUB behind the §17.4 provider decision. TelegramNotifier + SheetsNotifier
 * are REAL (phase 2, §11.3): they dispatch through injected, credential-gated
 * clients (`TelegramApi` / `SheetsApi` from ./telegram, ./sheets) and fall back to
 * a loud no-op log when TELEGRAM_BOT_TOKEN / GOOGLE_SA_JSON are unset — the client
 * resolvers return null, and every method here is best-effort and never throws.
 *
 * The transport lives in ./telegram + ./sheets (injectable `fetch`), so the whole
 * path is unit-testable with a fake HTTP client and no live credentials.
 *
 * Exposed via the @chaty/core root barrel (the package.json `exports` map is
 * frozen — same pattern as ./facts and ./anon-token; the integrator adds a
 * "./notify" subpath later).
 */

import {
  orderActionKeyboard,
  type InlineKeyboardButton,
  type InlineKeyboardMarkup,
  type TelegramApi,
  type TelegramCallResult,
} from "./telegram";
import {
  DEFAULT_SHEET_NAME,
  findStatusCell,
  orderRowValues,
  type OrderRowInput,
  type SheetsApi,
} from "./sheets";

// Re-exported through the @chaty/core root barrel (exports map frozen) so the
// web webhook + integrations layers import the transport from @chaty/core.
export * from "./telegram";
export * from "./sheets";

// ---------------------------------------------------------------------------
// Event payloads
// ---------------------------------------------------------------------------

/**
 * A handoff was requested (customer asked for a person, is upset, or the agent
 * could not answer). SPEC §14.4: the alert carries the customer's last three
 * lines plus a deep link to the conversation in the admin, so the owner can take
 * over from their phone within a minute.
 */
export interface HandoffAlert {
  tenantId: string;
  conversationId: string;
  /** Why the escalation fired (the tool's `reason`). */
  reason: string;
  /** Contact the customer left, when they did. */
  contactEmail?: string;
  contactPhone?: string;
  /**
   * The last few conversation lines (oldest→newest), each already prefixed with
   * its role, e.g. "customer: do you deliver to Batumi?". §14.4 wants the last
   * three; the Notifier renders whatever it is handed.
   */
  lastLines: string[];
  /** Absolute URL to the admin conversation view (§14.4 deep link). */
  deepLink: string;
}

/**
 * The tenant's credit balance is exhausted or crossing the low-water mark
 * (SPEC §5.5). Fired by the reservation path; the handler throttles it to at
 * most one per day per tenant.
 */
export interface LowCreditsAlert {
  tenantId: string;
  tenantName: string;
  /** Cached balance at the moment of the alert (0 on a hard zero). */
  creditBalance: number;
  /** "zero" when the balance hit 0; "threshold" at the 10% low-water mark. */
  kind: "zero" | "threshold";
}

/**
 * An order was placed (SPEC §11.3, phase 2). Declared now so the port is stable;
 * the orders module wires the emit later. Optional on the interface.
 */
export interface NewOrderAlert {
  tenantId: string;
  orderId: string;
  /** numeric(12,2) string — money is never a float (§3). */
  total: string;
  currency: string;
  deepLink: string;
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/**
 * Owner-facing notification dispatch. Implementations MUST be best-effort and
 * MUST NOT throw for a delivery failure — a notification problem can never break
 * a customer reply (the handler also try/catches, defense in depth). `newOrder`
 * is optional: phase-1 notifiers may omit it.
 */
export interface Notifier {
  handoff(payload: HandoffAlert): Promise<void>;
  lowCredits(payload: LowCreditsAlert): Promise<void>;
  newOrder?(payload: NewOrderAlert): Promise<void>;
}

// ---------------------------------------------------------------------------
// Structured log sink (injectable for tests)
// ---------------------------------------------------------------------------

/** One structured log line. `event` names the notification; the rest is payload. */
export interface NotifyLogRecord {
  event: "handoff" | "low_credits" | "new_order";
  [key: string]: unknown;
}

/** Sink the LoggingNotifier writes to. Defaults to console; injectable in tests. */
export type NotifyLogSink = (record: NotifyLogRecord) => void;

const defaultSink: NotifyLogSink = (record) => {
  // Single structured JSON line — greppable, and never a place for PII to leak
  // unmasked (contact fields included deliberately for the owner's own records).
  console.info(JSON.stringify({ level: "info", source: "chaty.notify", ...record }));
};

// ---------------------------------------------------------------------------
// LoggingNotifier — the v1 default
// ---------------------------------------------------------------------------

/**
 * Writes each event as one structured JSON line. This is the default the chat
 * handler injects until a transactional-email provider is chosen (§17.4). It is
 * genuinely useful in production too: the lines are the audit trail behind the
 * owner's Overview "recent handoffs" and low-credit banners.
 */
export class LoggingNotifier implements Notifier {
  private readonly sink: NotifyLogSink;

  constructor(sink: NotifyLogSink = defaultSink) {
    this.sink = sink;
  }

  async handoff(payload: HandoffAlert): Promise<void> {
    this.sink({
      event: "handoff",
      tenantId: payload.tenantId,
      conversationId: payload.conversationId,
      reason: payload.reason,
      ...(payload.contactEmail ? { contactEmail: payload.contactEmail } : {}),
      ...(payload.contactPhone ? { contactPhone: payload.contactPhone } : {}),
      lastLines: payload.lastLines,
      deepLink: payload.deepLink,
    });
  }

  async lowCredits(payload: LowCreditsAlert): Promise<void> {
    this.sink({
      event: "low_credits",
      tenantId: payload.tenantId,
      tenantName: payload.tenantName,
      creditBalance: payload.creditBalance,
      kind: payload.kind,
    });
  }

  async newOrder(payload: NewOrderAlert): Promise<void> {
    this.sink({
      event: "new_order",
      tenantId: payload.tenantId,
      orderId: payload.orderId,
      total: payload.total,
      currency: payload.currency,
      deepLink: payload.deepLink,
    });
  }
}

// ---------------------------------------------------------------------------
// EmailNotifier — STUB (real dispatch = the §17.4 email-provider decision)
// ---------------------------------------------------------------------------

export interface EmailNotifierConfig {
  /** Where alerts go, from notification_routes(channel='email') (§14.4). */
  to: string;
  /** From address — set once the provider lands. */
  from?: string;
}

/**
 * STUB. When Resend/Postmark is wired (SPEC §17.4), each method renders a
 * template and calls the provider SDK. Until then it does NOT silently succeed:
 * it logs a loud "not implemented" line (so a mis-provisioned email route is
 * visible in the logs) and returns — best-effort, never throwing into the reply
 * path.
 *
 * TODO(email-provider, §17.4): replace the log with real dispatch:
 *   - handoff:    "A customer needs a human — <lastLines> — open <deepLink>"
 *   - lowCredits: 10%-remaining + zero-balance emails (§5.5)
 *   - newOrder:   phase-2 order confirmation to the owner
 */
export class EmailNotifier implements Notifier {
  private readonly config: EmailNotifierConfig;
  private readonly log: NotifyLogSink;

  constructor(config: EmailNotifierConfig, log: NotifyLogSink = defaultSink) {
    this.config = config;
    this.log = log;
  }

  private todo(event: NotifyLogRecord["event"], payload: unknown): void {
    this.log({
      event,
      stub: "EmailNotifier",
      todo: "wire a transactional-email provider (§17.4)",
      to: this.config.to,
      payload,
    });
  }

  async handoff(payload: HandoffAlert): Promise<void> {
    // TODO(email-provider): render + send the §14.4 handoff email.
    this.todo("handoff", payload);
  }

  async lowCredits(payload: LowCreditsAlert): Promise<void> {
    // TODO(email-provider): send the §5.5 low-balance / zero email.
    this.todo("low_credits", payload);
  }

  async newOrder(payload: NewOrderAlert): Promise<void> {
    // TODO(email-provider): phase-2 owner order notification.
    this.todo("new_order", payload);
  }
}

// ---------------------------------------------------------------------------
// TelegramNotifier — REAL (phase-2 platform bot, §11.3/§14.4)
// ---------------------------------------------------------------------------

export interface TelegramNotifierConfig {
  /** Platform-bot chat id (notification_routes(channel='telegram'), §14.4). */
  chatId: string | number;
  /** Optional forum topic thread id for the tenant's chosen topic (§11.3). */
  messageThreadId?: number;
}

/** Short, human 8-char order handle for messages (never the money). */
function shortId(id: string): string {
  return id.replace(/-/g, "").slice(0, 8);
}

/**
 * Posts owner-facing alerts into the tenant's Telegram group/topic through the
 * ONE platform bot. Constructed with a resolved `TelegramApi` (or null when the
 * bot token is unset → loud no-op log). New-order alerts carry the §11.3
 * Confirm / Cancel / Mark-shipped inline buttons (callback_data = {action,
 * orderId}); handoff carries the §14.4 admin deep link as a URL button.
 * Best-effort: a Bot API failure never propagates.
 */
export class TelegramNotifier implements Notifier {
  private readonly api: TelegramApi | null;
  private readonly config: TelegramNotifierConfig;
  private readonly log: NotifyLogSink;

  constructor(
    api: TelegramApi | null,
    config: TelegramNotifierConfig,
    log: NotifyLogSink = defaultSink,
  ) {
    this.api = api;
    this.config = config;
    this.log = log;
  }

  private noop(event: NotifyLogRecord["event"], payload: unknown): void {
    this.log({
      event,
      channel: "telegram",
      delivered: false,
      configured: false,
      reason: "TELEGRAM_BOT_TOKEN unset — no platform bot",
      chatId: this.config.chatId,
      ...(this.config.messageThreadId ? { messageThreadId: this.config.messageThreadId } : {}),
      payload,
    });
  }

  private async send(text: string, replyMarkup?: InlineKeyboardMarkup): Promise<TelegramCallResult | null> {
    if (!this.api) return null;
    return this.api.sendMessage({
      chatId: this.config.chatId,
      text,
      ...(this.config.messageThreadId !== undefined ? { messageThreadId: this.config.messageThreadId } : {}),
      ...(replyMarkup ? { replyMarkup } : {}),
    });
  }

  async handoff(payload: HandoffAlert): Promise<void> {
    if (!this.api) return this.noop("handoff", payload);
    const lines = [
      "🙋 A customer needs a human",
      payload.reason ? `Reason: ${payload.reason}` : "",
      ...(payload.contactEmail ? [`Email: ${payload.contactEmail}`] : []),
      ...(payload.contactPhone ? [`Phone: ${payload.contactPhone}`] : []),
      "",
      ...payload.lastLines,
    ].filter((l) => l !== "");
    await this.send(lines.join("\n"), {
      inline_keyboard: [[{ text: "Open conversation", url: payload.deepLink }]],
    });
  }

  async lowCredits(payload: LowCreditsAlert): Promise<void> {
    if (!this.api) return this.noop("low_credits", payload);
    const text =
      payload.kind === "zero"
        ? `⚠️ ${payload.tenantName}: credit balance reached 0 — the assistant is now offline until you top up.`
        : `⚠️ ${payload.tenantName}: credits are running low (${payload.creditBalance} left).`;
    await this.send(text);
  }

  async newOrder(payload: NewOrderAlert): Promise<void> {
    if (!this.api) return this.noop("new_order", payload);
    const text = [
      "🛒 New order",
      `#${shortId(payload.orderId)}`,
      `Total: ${payload.total} ${payload.currency}`,
    ].join("\n");
    const actions = orderActionKeyboard(payload.orderId, "new");
    const rows: InlineKeyboardButton[][] = [
      ...(actions ? actions.inline_keyboard : []),
      [{ text: "Open in admin", url: payload.deepLink }],
    ];
    await this.send(text, { inline_keyboard: rows });
  }

  /**
   * Post a short status-change line into the topic (SPEC §11.3: "every status
   * change also posts a reply in the Telegram topic"). Called by the web
   * order-sync fan-out on both admin and Telegram-button transitions.
   */
  async orderStatusChanged(input: {
    orderId: string;
    fromStatus: string;
    toStatus: string;
    total: string;
    currency: string;
    byLabel?: string;
    deepLink: string;
  }): Promise<void> {
    if (!this.api) {
      return this.noop("new_order", { kind: "status_change", ...input });
    }
    const by = input.byLabel ? ` by ${input.byLabel}` : "";
    const text = [
      `#${shortId(input.orderId)} — ${input.fromStatus} → ${input.toStatus}${by}`,
      `Total: ${input.total} ${input.currency}`,
    ].join("\n");
    await this.send(text, {
      inline_keyboard: [[{ text: "Open in admin", url: input.deepLink }]],
    });
  }
}

// ---------------------------------------------------------------------------
// SheetsNotifier — REAL (phase-2 Google Sheets sync, §11.3)
// ---------------------------------------------------------------------------

export interface SheetsNotifierConfig {
  spreadsheetId: string;
  /** tab name; defaults to the "Orders" sheet layout in ./sheets. */
  sheetName?: string;
}

/**
 * Appends one row per order and updates the status cell on change (SPEC §11.3).
 * Constructed with a resolved `SheetsApi` (or null when GOOGLE_SA_JSON is unset
 * → loud no-op log). Best-effort: a Sheets API failure never propagates.
 */
export class SheetsNotifier {
  private readonly api: SheetsApi | null;
  private readonly spreadsheetId: string;
  private readonly sheetName: string;
  private readonly log: NotifyLogSink;

  constructor(
    api: SheetsApi | null,
    config: SheetsNotifierConfig,
    log: NotifyLogSink = defaultSink,
  ) {
    this.api = api;
    this.spreadsheetId = config.spreadsheetId;
    this.sheetName = config.sheetName ?? DEFAULT_SHEET_NAME;
    this.log = log;
  }

  private noop(kind: string, payload: unknown): void {
    this.log({
      event: "new_order",
      channel: "sheets",
      delivered: false,
      configured: false,
      reason: "GOOGLE_SA_JSON unset — no service account",
      kind,
      spreadsheetId: this.spreadsheetId,
      payload,
    });
  }

  async appendOrder(row: OrderRowInput): Promise<void> {
    if (!this.api) return this.noop("append", row);
    const res = await this.api.appendRow(this.spreadsheetId, this.sheetName, orderRowValues(row));
    if (!res.ok) {
      this.log({ event: "new_order", channel: "sheets", delivered: false, configured: true, error: res.error ?? "append_failed", orderId: row.orderId });
    }
  }

  async updateOrderStatus(orderId: string, status: string): Promise<void> {
    if (!this.api) return this.noop("status", { orderId, status });
    const cell = await findStatusCell(this.api, this.spreadsheetId, this.sheetName, orderId);
    if (!cell) {
      this.log({ event: "new_order", channel: "sheets", delivered: false, configured: true, reason: "row_not_found", orderId });
      return;
    }
    const res = await this.api.updateValues(this.spreadsheetId, cell, [[status]]);
    if (!res.ok) {
      this.log({ event: "new_order", channel: "sheets", delivered: false, configured: true, error: res.error ?? "update_failed", orderId });
    }
  }
}
