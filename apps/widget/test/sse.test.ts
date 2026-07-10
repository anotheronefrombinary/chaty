import { describe, expect, it } from "vitest";
import {
  UIMessageStreamDecoder,
  isHandoffToolResult,
  lowestVariantPrice,
  readUIMessageStream,
  toolResultToProductCards,
  type ProductCard,
  type UIMessagePart,
} from "../src/app/sse";

/** The exact wire bytes /v1/chat emits (captured from createUIMessageStreamResponse). */
const WIRE =
  'data: {"type":"text-start","id":"assistant-reply"}\n\n' +
  'data: {"type":"text-delta","id":"assistant-reply","delta":"Hello "}\n\n' +
  'data: {"type":"text-delta","id":"assistant-reply","delta":"world"}\n\n' +
  'data: {"type":"text-end","id":"assistant-reply"}\n\n' +
  'data: {"type":"data-toolResult","data":{"toolName":"search_products","output":{"products":[' +
  '{"id":"p1","name":"Runner","url":"https://x/p1","image":"https://x/p1.jpg","currency":"USD",' +
  '"variants":[{"options":{"size":"m"},"price":"79.90","stock":"in_stock","image":null},' +
  '{"options":{"size":"l"},"price":"49.99","stock":"in_stock","image":"https://x/v.jpg"}]}]}}}\n\n' +
  "data: [DONE]\n\n";

describe("UIMessageStreamDecoder", () => {
  it("parses a full stream into ordered parts and marks done", () => {
    const d = new UIMessageStreamDecoder();
    const parts = d.push(WIRE);
    expect(d.isDone()).toBe(true);
    expect(parts.map((p) => p.type)).toEqual([
      "text-start",
      "text-delta",
      "text-delta",
      "text-end",
      "data-toolResult",
    ]);
    expect(parts[1]?.delta).toBe("Hello ");
    expect(parts[4]?.data?.toolName).toBe("search_products");
  });

  it("buffers events split across chunk boundaries", () => {
    const d = new UIMessageStreamDecoder();
    const mid = Math.floor(WIRE.length / 2);
    const a = d.push(WIRE.slice(0, mid));
    const b = d.push(WIRE.slice(mid));
    const all = [...a, ...b];
    expect(all.map((p) => p.type)).toContain("data-toolResult");
    // No event is dropped or duplicated across the split.
    expect(all.filter((p) => p.type === "text-delta").length).toBe(2);
  });

  it("handles CRLF event separators", () => {
    const d = new UIMessageStreamDecoder();
    const parts = d.push('data: {"type":"text-delta","id":"x","delta":"hi"}\r\n\r\n');
    expect(parts).toHaveLength(1);
    expect(parts[0]?.delta).toBe("hi");
  });

  it("ignores malformed JSON events without throwing", () => {
    const d = new UIMessageStreamDecoder();
    const parts = d.push("data: not-json\n\ndata: {\"type\":\"text-delta\",\"delta\":\"ok\"}\n\n");
    expect(parts).toHaveLength(1);
    expect(parts[0]?.delta).toBe("ok");
  });
});

describe("lowestVariantPrice", () => {
  it("returns the lowest price as the original string", () => {
    expect(lowestVariantPrice([{ price: "79.90" }, { price: "49.99" }, { price: "120.00" }])).toBe("49.99");
  });
  it("ignores non-string / non-finite prices", () => {
    expect(lowestVariantPrice([{ price: 10 as unknown as string }, { price: "not" }, { price: "12.00" }])).toBe("12.00");
  });
  it("returns null when nothing is priceable", () => {
    expect(lowestVariantPrice([{ price: "abc" }, {}])).toBeNull();
  });
});

describe("toolResultToProductCards", () => {
  it("maps structured products into card view models", () => {
    const cards = toolResultToProductCards({
      products: [
        {
          id: "p1",
          name: "Runner",
          url: "https://x/p1",
          image: "https://x/p1.jpg",
          currency: "USD",
          variants: [{ price: "79.90", image: null }, { price: "49.99", image: "https://x/v.jpg" }],
        },
      ],
    });
    expect(cards).toEqual<ProductCard[]>([
      { id: "p1", name: "Runner", url: "https://x/p1", image: "https://x/p1.jpg", currency: "USD", fromPrice: "49.99" },
    ]);
  });

  it("falls back to a variant image when the product image is missing", () => {
    const [card] = toolResultToProductCards({
      products: [{ id: "p1", name: "P", currency: "USD", variants: [{ price: "5.00", image: "https://x/v.jpg" }] }],
    });
    expect(card?.image).toBe("https://x/v.jpg");
  });

  it("drops products missing an id or name, and non-arrays", () => {
    expect(toolResultToProductCards({ products: [{ name: "no-id" }, { id: "x" }] })).toEqual([]);
    expect(toolResultToProductCards({})).toEqual([]);
    expect(toolResultToProductCards(null)).toEqual([]);
  });
});

describe("isHandoffToolResult", () => {
  it("detects a successful request_human_handoff data part", () => {
    const part: UIMessagePart = { type: "data-toolResult", data: { toolName: "request_human_handoff", output: { ok: true } } };
    expect(isHandoffToolResult(part)).toBe(true);
  });
  it("is false for other tools or unsuccessful handoff", () => {
    expect(isHandoffToolResult({ type: "data-toolResult", data: { toolName: "search_products", output: {} } })).toBe(false);
    expect(isHandoffToolResult({ type: "data-toolResult", data: { toolName: "request_human_handoff", output: { ok: false } } })).toBe(false);
  });
});

describe("readUIMessageStream", () => {
  function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    });
  }

  it("dispatches text deltas and product cards across arbitrary chunk splits", async () => {
    // Split the wire mid-event to prove streaming reassembly.
    const chunks = [WIRE.slice(0, 30), WIRE.slice(30, 200), WIRE.slice(200)];
    let text = "";
    const cards: ProductCard[] = [];
    let handoff = false;
    await readUIMessageStream(streamOf(chunks), {
      onTextDelta: (d) => (text += d),
      onProductCards: (c) => cards.push(...c),
      onHandoffOffered: () => (handoff = true),
    });
    expect(text).toBe("Hello world");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.fromPrice).toBe("49.99");
    expect(handoff).toBe(false);
  });

  it("fires onHandoffOffered when the handoff tool result streams", async () => {
    const wire =
      'data: {"type":"text-delta","id":"a","delta":"Let me connect you."}\n\n' +
      'data: {"type":"data-toolResult","data":{"toolName":"request_human_handoff","output":{"ok":true}}}\n\n' +
      "data: [DONE]\n\n";
    let handoff = false;
    await readUIMessageStream(streamOf([wire]), { onHandoffOffered: () => (handoff = true) });
    expect(handoff).toBe(true);
  });
});
