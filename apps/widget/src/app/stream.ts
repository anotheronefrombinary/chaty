/**
 * Widget consumer for the §11.4 persistent takeover channel (GET /v1/stream).
 *
 * The per-request /v1/chat SSE can't push into an idle widget, so once a
 * conversation exists the widget holds this channel open to receive the
 * "a human has joined" status and any human replies. Two layers:
 *
 *   - a PURE decoder/dispatcher (ConversationStreamDecoder + dispatch) that turns
 *     the server's `id:/event:/data:` SSE framing into typed callbacks — unit
 *     tested against exact bytes, no network.
 *   - openConversationStream(): a fetch-based reader with reconnect. It sends the
 *     anonToken as a Bearer header (never in the URL), opens with `from=latest`
 *     so it does NOT re-render the transcript already on screen, then resumes
 *     with `Last-Event-ID` on every reconnect so a blip never drops a message.
 *
 * fetch (not EventSource) is used deliberately: EventSource cannot set an
 * Authorization header, and the widget already reads streams by hand (sse.ts).
 */

export interface ConversationStreamEvent {
  /** SSE `event:` name — "status" | "message" (defaults to "message"). */
  event: string;
  /** SSE `id:` — the message seq / cursor, for Last-Event-ID resume. */
  id: string | null;
  /** Parsed `data:` JSON, or null when absent/unparseable. */
  data: unknown;
}

/** Incremental decoder: feed chunks, get back complete events. Streaming-safe. */
export class ConversationStreamDecoder {
  private buffer = "";

  push(chunk: string): ConversationStreamEvent[] {
    this.buffer += chunk;
    const out: ConversationStreamEvent[] = [];
    for (let sep = this.nextBoundary(); sep !== -1; sep = this.nextBoundary()) {
      const raw = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(this.boundaryEnd(sep));
      const ev = parseBlock(raw);
      if (ev) out.push(ev);
    }
    return out;
  }

  private nextBoundary(): number {
    const lf = this.buffer.indexOf("\n\n");
    const crlf = this.buffer.indexOf("\r\n\r\n");
    if (lf === -1) return crlf;
    if (crlf === -1) return lf;
    return Math.min(lf, crlf);
  }

  private boundaryEnd(idx: number): number {
    return this.buffer.startsWith("\r\n\r\n", idx) ? idx + 4 : idx + 2;
  }
}

/** Parse one raw SSE block into an event, or null (comment/heartbeat/empty). */
function parseBlock(raw: string): ConversationStreamEvent | null {
  let event: string | null = null;
  let id: string | null = null;
  const dataLines: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed === "" || trimmed.startsWith(":")) continue; // comment / heartbeat
    const c = trimmed.indexOf(":");
    const field = c === -1 ? trimmed : trimmed.slice(0, c);
    const value = c === -1 ? "" : trimmed.slice(c + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "id") id = value;
    else if (field === "data") dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  let data: unknown = null;
  try {
    data = JSON.parse(dataLines.join("\n"));
  } catch {
    data = null;
  }
  return { event: event ?? "message", id, data };
}

export interface IncomingMessage {
  seq: number;
  role: string;
  content: string | null;
}

export interface ConversationStreamHandlers {
  /** Conversation status changed ("human" = a person joined; "ai" = handed back). */
  onStatus?(status: string): void;
  /** A message landed on the channel (customer's own echoes included — filter by role). */
  onMessage?(msg: IncomingMessage): void;
  /** The latest event id (seq) seen — the resume cursor. */
  onEventId?(id: string): void;
}

/** Route one decoded event to the typed handlers. Defensive: bad shapes ignored. */
export function dispatchConversationEvent(
  ev: ConversationStreamEvent,
  handlers: ConversationStreamHandlers,
): void {
  if (ev.id !== null) handlers.onEventId?.(ev.id);
  if (ev.event === "status") {
    const status = (ev.data as { status?: unknown } | null)?.status;
    if (typeof status === "string") handlers.onStatus?.(status);
    return;
  }
  if (ev.event === "message") {
    const d = ev.data as { seq?: unknown; role?: unknown; content?: unknown } | null;
    if (d && typeof d.seq === "number" && typeof d.role === "string") {
      handlers.onMessage?.({
        seq: d.seq,
        role: d.role,
        content: typeof d.content === "string" ? d.content : null,
      });
    }
  }
}

/** Drive the decoder over a Response body until it ends. */
export async function readConversationStream(
  body: ReadableStream<Uint8Array>,
  handlers: ConversationStreamHandlers,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new ConversationStreamDecoder();
  const textDecoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = textDecoder.decode(value, { stream: true });
      for (const ev of decoder.push(chunk)) dispatchConversationEvent(ev, handlers);
    }
    const tail = textDecoder.decode();
    if (tail) for (const ev of decoder.push(tail)) dispatchConversationEvent(ev, handlers);
  } finally {
    reader.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// The reconnecting opener
// ---------------------------------------------------------------------------

export interface OpenConversationStreamOptions {
  fetchFn: typeof fetch;
  /** "" for same-origin (the iframe app). */
  baseUrl: string;
  publicKey: string;
  anonToken: string;
  conversationId: string;
  handlers: ConversationStreamHandlers;
  /** Reconnect backoff in ms (default 2000). */
  reconnectMs?: number;
}

const DEFAULT_RECONNECT_MS = 2000;

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

/**
 * Open the persistent stream and keep it open (reconnecting on drops). Returns a
 * close() that tears it down. Best-effort throughout — a failure here never
 * breaks the chat path; it just means no live takeover push until reconnect.
 */
export function openConversationStream(opts: OpenConversationStreamOptions): () => void {
  const ac = new AbortController();
  const reconnectMs = opts.reconnectMs ?? DEFAULT_RECONNECT_MS;
  let stopped = false;
  let lastEventId: string | null = null;

  const wrapped: ConversationStreamHandlers = {
    ...opts.handlers,
    onEventId: (id) => {
      lastEventId = id;
      opts.handlers.onEventId?.(id);
    },
  };

  void (async () => {
    while (!stopped && !ac.signal.aborted) {
      try {
        const params = new URLSearchParams({
          conversation: opts.conversationId,
          key: opts.publicKey,
        });
        // First connect (no cursor yet) → "from=latest": stream only NEW events,
        // don't replay the transcript already rendered from /v1/chat.
        if (lastEventId === null) params.set("from", "latest");
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
          Authorization: `Bearer ${opts.anonToken}`,
        };
        if (lastEventId !== null) headers["Last-Event-ID"] = lastEventId;

        const res = await opts.fetchFn(`${opts.baseUrl}/v1/stream?${params.toString()}`, {
          method: "GET",
          headers,
          signal: ac.signal,
        });

        if (!res.ok || !res.body) {
          // A 4xx (bad token / forbidden / gone) is terminal; 429/5xx → retry.
          if (res.status >= 400 && res.status < 500 && res.status !== 429) {
            stopped = true;
            break;
          }
          await delay(reconnectMs, ac.signal);
          continue;
        }
        await readConversationStream(res.body, wrapped);
        // The server closed the stream (or it ended) → loop and reconnect.
      } catch {
        // Network error / abort → fall through to backoff (or exit if stopped).
      }
      if (!stopped && !ac.signal.aborted) await delay(reconnectMs, ac.signal);
    }
  })();

  return () => {
    stopped = true;
    ac.abort();
  };
}
