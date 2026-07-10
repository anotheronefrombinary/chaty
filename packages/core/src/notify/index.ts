/**
 * @chaty/core/notify — the Notifier port (SPEC §14.4 handoff & alert routing,
 * §5.5 low-credit alerts, §11.3 new-order alerts).
 *
 * A Notifier dispatches owner-facing events. The chat handler injects one so the
 * agent's request_human_handoff tool and the zero-balance reservation path can
 * fire real notifications without the domain/agent layers knowing HOW they are
 * delivered (email vs Telegram vs log).
 *
 * v1 default: LoggingNotifier — structured JSON to the process log. Real dispatch
 * (transactional email, phase-2 Telegram bot) lands behind the §17.4 provider
 * decision; EmailNotifier / TelegramNotifier are STUBS here with explicit TODO
 * markers so the wiring is in place and the failure mode is loud, never silent.
 *
 * Pure module: no DB, no HTTP client of its own. The handler enriches payloads
 * (fetching the §14.4 "last three lines" + building the admin deep link) before
 * calling handoff(); the Notifier only delivers.
 *
 * Exposed via the @chaty/core root barrel (the package.json `exports` map is
 * frozen — same pattern as ./facts and ./anon-token; the integrator adds a
 * "./notify" subpath later).
 */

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
// TelegramNotifier — STUB (phase-2 platform bot)
// ---------------------------------------------------------------------------

export interface TelegramNotifierConfig {
  /** Platform-bot chat id (notification_routes(channel='telegram'), §14.4). */
  chatId: string;
  /** Optional forum topic id for the tenant's thread. */
  messageThreadId?: string;
}

/**
 * STUB. Phase-2 (§11.1): the platform Telegram bot posts alerts to the owner's
 * group/topic. Until the bot exists this logs a loud "not implemented" line and
 * returns — best-effort, never throwing.
 *
 * TODO(telegram-bot, §11.1/§14.4): call the Bot API sendMessage with chatId +
 * message_thread_id; the handoff message carries the deep link as an inline
 * button so the owner taps straight into the admin conversation.
 */
export class TelegramNotifier implements Notifier {
  private readonly config: TelegramNotifierConfig;
  private readonly log: NotifyLogSink;

  constructor(config: TelegramNotifierConfig, log: NotifyLogSink = defaultSink) {
    this.config = config;
    this.log = log;
  }

  private todo(event: NotifyLogRecord["event"], payload: unknown): void {
    this.log({
      event,
      stub: "TelegramNotifier",
      todo: "wire the phase-2 platform Telegram bot (§11.1)",
      chatId: this.config.chatId,
      ...(this.config.messageThreadId ? { messageThreadId: this.config.messageThreadId } : {}),
      payload,
    });
  }

  async handoff(payload: HandoffAlert): Promise<void> {
    // TODO(telegram-bot): sendMessage with the §14.4 deep-link button.
    this.todo("handoff", payload);
  }

  async lowCredits(payload: LowCreditsAlert): Promise<void> {
    // TODO(telegram-bot): low-balance alert to the owner's topic.
    this.todo("low_credits", payload);
  }

  async newOrder(payload: NewOrderAlert): Promise<void> {
    // TODO(telegram-bot): phase-2 order alert to the owner's topic.
    this.todo("new_order", payload);
  }
}
