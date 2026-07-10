/**
 * Per-conversation LISTEN/NOTIFY channel naming + the wire event shapes for the
 * §11.4 takeover transport.
 *
 * A conversation's push channel is derived deterministically from its UUID so
 * the SSE endpoint (LISTEN) and the takeover/reply actions (NOTIFY) always agree
 * without any shared registry. The name is a SAFE Postgres identifier by
 * construction: `chaty_conv_` + the uuid's 32 lowercase hex digits — no quoting
 * hazards, no injection surface (the input is a validated uuid, the output is
 * re-checked against a strict regex before it can reach a LISTEN string).
 *
 * NOTIFY is only ever a WAKE hint (§11.4: "NOTIFY alone is fire-and-forget and
 * would drop a human's message on any blip"). The authoritative read is always
 * from the messages table under the caller's tenant RLS — so the payload here
 * carries at most a type + seq, never message content.
 */
import { z } from "zod";

const uuidSchema = z.uuid();

/** A valid derived channel name — asserted before any LISTEN/UNLISTEN string. */
const CHANNEL_RE = /^chaty_conv_[0-9a-f]{32}$/;

/**
 * The NOTIFY payload on a conversation channel. Purely a wake hint: subscribers
 * re-read from the DB regardless, so these fields only let a handler skip an
 * unnecessary query — never a source of truth.
 */
export type ConversationNotifyEvent =
  | { type: "message"; seq: number }
  | { type: "status"; status: string };

/** Derive the (injection-safe) Postgres channel name for a conversation. */
export function conversationChannel(conversationId: string): string {
  const parsed = uuidSchema.safeParse(conversationId);
  if (!parsed.success) {
    throw new Error("conversationChannel: conversationId must be a uuid");
  }
  const name = `chaty_conv_${parsed.data.replace(/-/g, "").toLowerCase()}`;
  if (!CHANNEL_RE.test(name)) {
    // Unreachable given a valid uuid — but the LISTEN string trusts this.
    throw new Error("conversationChannel: derived channel failed validation");
  }
  return name;
}

/** Re-assert a channel name right before it reaches a LISTEN/UNLISTEN string. */
export function assertChannel(channel: string): string {
  if (!CHANNEL_RE.test(channel)) {
    throw new Error("assertChannel: refusing to LISTEN on an unsafe channel name");
  }
  return channel;
}

// ---------------------------------------------------------------------------
// SSE framing (server → client)
// ---------------------------------------------------------------------------

/** A message as pushed onto the stream (never carries token counts / cost). */
export interface StreamMessage {
  seq: number;
  role: string;
  content: string | null;
  createdAt: string | null;
}

/**
 * Frame a message event. The SSE `id:` line is the message `seq` — so an
 * EventSource (or our fetch-based reader) resumes with `Last-Event-ID: <seq>`
 * and the server replays `where seq > $lastEventId` (§11.4).
 */
export function sseMessage(m: StreamMessage): string {
  const data = JSON.stringify({
    seq: m.seq,
    role: m.role,
    content: m.content,
    createdAt: m.createdAt,
  });
  return `id: ${m.seq}\nevent: message\ndata: ${data}\n\n`;
}

/**
 * Frame a status event ("a human has joined" / "handed back to AI"). It carries
 * the current cursor as its `id:` so a client that connects to an idle
 * conversation still gets a concrete resume point before any message arrives —
 * closing the gap where a message lands during a reconnect with no prior id.
 */
export function sseStatus(status: string, cursor: number): string {
  return `id: ${cursor}\nevent: status\ndata: ${JSON.stringify({ status })}\n\n`;
}

/** An SSE comment — the heartbeat that keeps intermediaries from idling us out. */
export const SSE_HEARTBEAT = ": ping\n\n";
