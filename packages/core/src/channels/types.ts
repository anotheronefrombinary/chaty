/**
 * SPEC §11.1 — the channel inbound abstraction.
 *
 * "Everything runs on the v1 core unchanged" (§11 intro): a channel adapter
 * normalizes an inbound platform message into {externalUserId, text,
 * attachments?}, and the dispatcher (dispatch.ts) turns that into the SAME
 * conversations/messages rows the widget uses and calls the SAME agent
 * (runAgent). This file is the contract 6 downstream agents build concrete
 * adapters (Telegram → WhatsApp → Messenger/Instagram) against.
 *
 * Concrete adapters are NOT implemented here — only the interfaces + a mock.
 */
import { z } from "zod";

/** The four §11.1 customer channels. WhatsApp/Meta channels ship DORMANT (Meta app-review). */
export const CHANNEL_PLATFORMS = [
  "telegram",
  "whatsapp",
  "messenger",
  "instagram",
] as const;
export type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];
export const channelPlatformSchema = z.enum(CHANNEL_PLATFORMS);

/** An inbound media attachment the adapter parsed off the platform payload. */
export interface InboundAttachment {
  /** image | file | audio | video | location | sticker | … (adapter-defined) */
  type: string;
  /** A platform URL or opaque id the adapter can later resolve; optional. */
  url?: string;
  /** Human label / filename, when the platform supplies one. */
  name?: string;
  /** MIME type, when known. */
  mimeType?: string;
}

/**
 * The normalized inbound shape every adapter produces (parseInbound → these).
 * `externalUserId` is the STABLE per-channel identity of the sender (Telegram
 * from.id, WhatsApp wa_id, Messenger/IG PSID) — the dispatcher maps it to a
 * per-channel end_user so a returning customer keeps one thread.
 */
export interface NormalizedInbound {
  /** stable per-channel sender id (string form) — the end_user identity key */
  externalUserId: string;
  /** the message text (already extracted; empty string for attachment-only messages) */
  text: string;
  /** parsed attachments, if any */
  attachments?: InboundAttachment[];
  /** the platform's own message id, for adapters that want inbound idempotency */
  externalMessageId?: string;
  /** the sender's display name, stamped onto the end_user on first contact */
  displayName?: string;
}

/**
 * A resolved channel connection with DECRYPTED credentials (§14.6). The row in
 * channel_connections stores the AES-GCM ciphertext; resolveChannelConnection
 * decrypts it into `credentials` here. Adapters read tokens from `credentials`;
 * they NEVER see the ciphertext and MUST NOT log it.
 */
export interface ChannelConnection {
  id: string;
  tenantId: string;
  platform: ChannelPlatform;
  /** bot username | phone_number_id | page_id (null until configured) */
  externalRef: string | null;
  /** active | disabled | failed */
  status: string;
  /** DECRYPTED credential object (bot token / OAuth token / phone_number_id …) */
  credentials: Record<string, unknown>;
}

/** The tenant view the dispatcher needs (mirrors the widget handler's PublicTenant subset). */
export interface ChannelTenant {
  id: string;
  name: string;
  /** §17.3 per-tenant kill switch — when true the agent is not invoked. */
  agentPaused: boolean;
  /** tenant.litellm_key — required for the litellm provider; null fails closed. */
  litellmKey?: string | null;
  /** tenant.settings — read by runAgent (model override, tone, allowed_domains …). */
  settings?: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Adapter registry contract (§11.1) — A/B/C register concrete adapters here.
// ---------------------------------------------------------------------------

/**
 * What an adapter's verifyWebhook receives. HTTP-free (core is pure TS): the web
 * route hands over the raw body, headers, parsed query, and the resolved
 * connection. Telegram uses the secret_token header; Meta uses a GET
 * hub.challenge echo + an X-Hub-Signature-256 HMAC over rawBody.
 */
export interface ChannelWebhookRequest {
  method: string;
  headers: Record<string, string | null | undefined>;
  rawBody: string;
  query: Record<string, string | undefined>;
  connection: ChannelConnection;
  env?: Record<string, string | undefined>;
}

/**
 * verifyWebhook's verdict. `challengeResponse` lets a GET verification handshake
 * (Meta's hub.challenge) echo a value back through the route; `reason` explains
 * a rejection for logs (never contains secrets).
 */
export interface WebhookVerification {
  ok: boolean;
  challengeResponse?: string;
  reason?: string;
}

/** Outcome of sending one outbound message back to the platform. Best-effort. */
export interface ChannelSendResult {
  ok: boolean;
  error?: string;
  /**
   * The platform's numeric error code, when the adapter's Graph client
   * returned one (e.g. Meta's 190 = invalid/expired OAuth token). Whole-
   * branch review item 3: this is the seam the webhook dispatch layer uses
   * to flip a channel_connections row to `needs_reauth` on a send-time 190 —
   * the only place that lifecycle transition is actually OBSERVABLE, since
   * every SP1 connect row is written with a non-expiring token
   * (expires_at: null, C6) so the token-refresh sweep never sees it.
   */
  errorCode?: number;
  externalMessageId?: string;
}

/**
 * The registry interface concrete channel adapters implement (§11.1). Live HTTP
 * (verify signatures, send replies) goes through the adapter so it is
 * credential-gated and injectable/mockable end to end.
 */
export interface ChannelAdapter {
  platform: ChannelPlatform;
  /** Verify a webhook delivery is authentic (secret header / HMAC / challenge). */
  verifyWebhook(
    req: ChannelWebhookRequest,
  ): Promise<WebhookVerification> | WebhookVerification;
  /** Normalize a verified webhook body into zero or more inbound messages. */
  parseInbound(body: unknown): NormalizedInbound[];
  /** Send `text` back to `externalUserId` on `conn` (a live platform call). */
  sendMessage(
    conn: ChannelConnection,
    externalUserId: string,
    text: string,
  ): Promise<ChannelSendResult>;
}

// ---------------------------------------------------------------------------
// Agent-runner port (§11.1 "calls runAgent") — injected so core never depends
// on @chaty/agent (that would invert the workspace dependency: agent → core).
// The web webhook route provides a thin wrapper that calls @chaty/agent's
// runAgent with mode:'widget' + the injected notifier/orderNotifier and maps
// its AgentRun → ChannelAgentResult ({ text: run.buffered.text, handoff:
// run.handoff, usage: run.usage, toolCalls: run.debug.toolCalls }). It also
// forwards input.pendingOrder into runAgent and lifts any fresh preview_order
// result back out as result.pendingOrder (§11.3 two-phase order threading).
// ---------------------------------------------------------------------------

export interface HistoryMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * A previewed-but-unconfirmed order carried across channel turns (SPEC §11.3).
 * Mirrors the widget's PendingOrderRecord and the agent's PendingOrder: the
 * confirmation_token minted by preview_order on a PRIOR turn, re-surfaced on the
 * NEXT turn so a customer's bare "yes" reaches create_order (the §4 history
 * window strips tool results, so the token would otherwise be lost). The channel
 * dispatcher loads it (getChannelPendingOrder), the runner threads it into
 * runAgent (→ create_order), and persists any fresh preview for the turn after.
 */
export interface ChannelPendingOrder {
  /** The confirmation_token from the prior turn's preview_order. */
  token: string;
  /** The human summary the model read back, re-shown so it need not re-derive it. */
  summary: string;
  /** Absolute expiry, unix seconds — a stale preview is not surfaced. */
  expiresAt: number;
}

export interface ChannelAgentRunInput {
  tenant: {
    id: string;
    name: string;
    litellmKey?: string | null;
    settings?: Record<string, unknown> | null;
  };
  conversation: { id: string };
  history: readonly HistoryMessage[];
  message: string;
  /**
   * A prior turn's previewed order awaiting confirmation (§11.3), loaded by the
   * dispatcher. The runner forwards it to runAgent's `pendingOrder` so the model
   * reminder + the server-threaded confirmation_token reach create_order.
   */
  pendingOrder?: ChannelPendingOrder;
}

export interface ChannelAgentResult {
  /** The vetted assistant reply the adapter sends back. */
  text: string;
  /** True when the reply is the honest handoff fallback (guard failure). */
  handoff: boolean;
  /**
   * §16 ask_team: set when the agent escalated a genuine knowledge gap to a human
   * this turn instead of replying. `text` is then empty — the SAME suppression as
   * the guard-failure path. The dispatcher refunds the reservation (no reply was
   * produced) and surfaces this so the webhook posts the question to the team
   * Helpcenter. Absent on every normal turn.
   */
  askTeam?: { question: string };
  usage: { inputTokens?: number | undefined; outputTokens?: number | undefined };
  /** Optional tool-call trace persisted alongside the assistant message. */
  toolCalls?: unknown;
  /**
   * A preview_order result minted on THIS turn awaiting confirmation next turn
   * (§11.3). The runner extracts it from the run's tool results; the dispatcher
   * persists it on the assistant message so getChannelPendingOrder can bridge it
   * to the following turn.
   */
  pendingOrder?: ChannelPendingOrder;
}

export type ChannelAgentRunner = (
  input: ChannelAgentRunInput,
) => Promise<ChannelAgentResult>;

// ---------------------------------------------------------------------------
// dispatchInbound result
// ---------------------------------------------------------------------------

export type ChannelDispatchResult =
  | {
      /** The agent replied; `text` is what the adapter should send back. */
      status: "replied";
      conversationId: string;
      text: string;
      handoff: boolean;
      usage: { inputTokens?: number | undefined; outputTokens?: number | undefined };
    }
  | {
      /** A human owns the thread (status != 'ai'); persisted, no agent, no charge. */
      status: "queued";
      conversationId: string;
      reason: "human_takeover";
    }
  | {
      /** No reply generated; message persisted so it is not lost. */
      status: "skipped";
      conversationId: string;
      reason: "agent_paused" | "no_credits";
    }
  | {
      /**
       * §16 ask_team escalation: the agent asked a human instead of replying, so
       * there is NO customer text this turn. The reserved credit was refunded and
       * NO (empty) assistant message was persisted. `askTeam` carries the
       * standalone question the webhook posts to the team Helpcenter (absent only
       * for a degenerate empty draft, which is likewise uncharged and sends
       * nothing).
       */
      status: "ask_team";
      conversationId: string;
      askTeam?: { question: string };
    };
