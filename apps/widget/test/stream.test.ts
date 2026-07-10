import { describe, expect, it } from "vitest";
import {
  ConversationStreamDecoder,
  dispatchConversationEvent,
  openConversationStream,
  readConversationStream,
  type ConversationStreamHandlers,
  type IncomingMessage,
} from "../src/app/stream";

/** Exact server framing from @/lib/inbox (id:/event:/data:). */
const WIRE =
  'id: 0\nevent: status\ndata: {"status":"ai"}\n\n' +
  'id: 5\nevent: message\ndata: {"seq":5,"role":"user","content":"hi there"}\n\n' +
  ": ping\n\n" +
  'id: 6\nevent: status\ndata: {"status":"human"}\n\n' +
  'id: 7\nevent: message\ndata: {"seq":7,"role":"assistant","content":"a human replies"}\n\n';

describe("ConversationStreamDecoder", () => {
  it("parses status + message events and skips heartbeats", () => {
    const d = new ConversationStreamDecoder();
    const events = d.push(WIRE);
    expect(events.map((e) => e.event)).toEqual(["status", "message", "status", "message"]);
    expect(events[0]?.data).toEqual({ status: "ai" });
    expect(events[1]?.id).toBe("5");
    expect(events[3]?.data).toMatchObject({ seq: 7, role: "assistant", content: "a human replies" });
  });

  it("buffers events split across chunk boundaries", () => {
    const d = new ConversationStreamDecoder();
    const mid = Math.floor(WIRE.length / 2);
    const all = [...d.push(WIRE.slice(0, mid)), ...d.push(WIRE.slice(mid))];
    expect(all.filter((e) => e.event === "message").length).toBe(2);
    expect(all.filter((e) => e.event === "status").length).toBe(2);
  });

  it("handles CRLF separators and ignores malformed data", () => {
    const d = new ConversationStreamDecoder();
    const events = d.push(
      'id: 1\r\nevent: status\r\ndata: {"status":"human"}\r\n\r\n' +
        "event: message\ndata: not-json\n\n",
    );
    expect(events).toHaveLength(2);
    expect(events[0]?.data).toEqual({ status: "human" });
    expect(events[1]?.data).toBeNull();
  });
});

describe("dispatchConversationEvent", () => {
  it("routes status, message, and event-id to the right handlers", () => {
    const statuses: string[] = [];
    const messages: IncomingMessage[] = [];
    const ids: string[] = [];
    const handlers: ConversationStreamHandlers = {
      onStatus: (s) => statuses.push(s),
      onMessage: (m) => messages.push(m),
      onEventId: (id) => ids.push(id),
    };
    for (const ev of new ConversationStreamDecoder().push(WIRE)) {
      dispatchConversationEvent(ev, handlers);
    }
    expect(statuses).toEqual(["ai", "human"]);
    expect(messages.map((m) => m.content)).toEqual(["hi there", "a human replies"]);
    expect(ids).toEqual(["0", "5", "6", "7"]);
  });
});

/** A ReadableStream over a single string, then closed. */
function bodyOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

describe("readConversationStream", () => {
  it("drives handlers over a Response body", async () => {
    const messages: IncomingMessage[] = [];
    const statuses: string[] = [];
    await readConversationStream(bodyOf(WIRE), {
      onStatus: (s) => statuses.push(s),
      onMessage: (m) => messages.push(m),
    });
    expect(statuses).toEqual(["ai", "human"]);
    expect(messages).toHaveLength(2);
  });
});

describe("openConversationStream", () => {
  it("first connects with from=latest, resumes with Last-Event-ID, sends the Bearer token", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    let connection = 0;
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers });
      connection += 1;
      if (connection === 1) {
        // First stream: one message with id 42, then close (server ended).
        return new Response(
          bodyOf('id: 42\nevent: message\ndata: {"seq":42,"role":"assistant","content":"hello"}\n\n'),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      // Second connect observed → we have what we need; stall until aborted.
      return new Response(bodyOf(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const got: IncomingMessage[] = [];
    const close = openConversationStream({
      fetchFn,
      baseUrl: "",
      publicKey: "pk_test_x",
      anonToken: "tok-abc",
      conversationId: "11111111-1111-1111-1111-111111111111",
      reconnectMs: 5,
      handlers: { onMessage: (m) => got.push(m) },
    });

    // Wait for the reconnect (second fetch) to happen.
    await waitUntil(() => calls.length >= 2, 1000);
    close();

    expect(got.map((m) => m.content)).toEqual(["hello"]);
    // First connect: from=latest, no Last-Event-ID.
    expect(calls[0]?.url).toContain("from=latest");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok-abc");
    expect(calls[0]?.headers["Last-Event-ID"]).toBeUndefined();
    // Reconnect resumes from the last seq, no from=latest.
    expect(calls[1]?.headers["Last-Event-ID"]).toBe("42");
    expect(calls[1]?.url).not.toContain("from=latest");
  });

  it("stops (no reconnect) on a terminal 403", async () => {
    let count = 0;
    const fetchFn = (async () => {
      count += 1;
      return new Response(JSON.stringify({ error: "forbidden_conversation" }), { status: 403 });
    }) as unknown as typeof fetch;
    const close = openConversationStream({
      fetchFn,
      baseUrl: "",
      publicKey: "pk",
      anonToken: "t",
      conversationId: "22222222-2222-2222-2222-222222222222",
      reconnectMs: 5,
      handlers: {},
    });
    await new Promise((r) => setTimeout(r, 60));
    close();
    expect(count).toBe(1);
  });
});

async function waitUntil(pred: () => boolean, ms: number): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitUntil timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}
