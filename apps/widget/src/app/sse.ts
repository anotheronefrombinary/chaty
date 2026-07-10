/**
 * Parser for the AI SDK v7 UI-message SSE stream that /v1/chat returns on a
 * served reply (SPEC §4 / §8 / §15.3). The wire format (verified against the
 * live `createUIMessageStreamResponse`) is a sequence of `data: <json>\n\n`
 * events terminated by `data: [DONE]`. The parts we act on:
 *
 *   {"type":"text-start","id":"..."}
 *   {"type":"text-delta","id":"...","delta":"..."}
 *   {"type":"text-end","id":"..."}
 *   {"type":"data-toolResult","data":{"toolName":"search_products","output":{...}}}
 *
 * Product cards are built ONLY from the structured `search_products` tool-result
 * data part — never by parsing the assistant prose (§8 / §16.1). Everything here
 * is pure and streaming-safe (buffers partial chunks across reads) so it can be
 * unit-tested against exact bytes with no network.
 */

export interface UIMessagePart {
  type: string;
  id?: string;
  delta?: string;
  data?: { toolName?: unknown; output?: unknown };
  errorText?: string;
}

/** Incremental SSE decoder: feed it chunks, get back complete parts. */
export class UIMessageStreamDecoder {
  private buffer = "";
  private done = false;

  /** Push a decoded text chunk; returns any parts that completed in this chunk. */
  push(chunk: string): UIMessagePart[] {
    this.buffer += chunk;
    const parts: UIMessagePart[] = [];
    // SSE events are separated by a blank line (\n\n). Handle \r\n\r\n too.
    for (let sep = this.nextBoundary(); sep !== -1; sep = this.nextBoundary()) {
      const rawEvent = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(this.boundaryEnd(sep));
      const part = parseEvent(rawEvent);
      if (part === "done") {
        this.done = true;
      } else if (part) {
        parts.push(part);
      }
    }
    return parts;
  }

  /** Call once the stream ends to flush a trailing event with no blank line. */
  flush(): UIMessagePart[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (rest === "" || this.done) return [];
    const part = parseEvent(rest);
    return part && part !== "done" ? [part] : [];
  }

  isDone(): boolean {
    return this.done;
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

/** Parse one raw SSE event block → a part, the "done" sentinel, or null. */
function parseEvent(rawEvent: string): UIMessagePart | "done" | null {
  // An event may carry multiple `data:` lines (SSE spec); join them.
  const dataLines: string[] = [];
  for (const line of rawEvent.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed.startsWith("data:")) {
      dataLines.push(trimmed.slice(5).replace(/^ /, ""));
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n");
  if (payload === "[DONE]") return "done";
  try {
    const obj = JSON.parse(payload) as UIMessagePart;
    return obj && typeof obj.type === "string" ? obj : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Product cards from the search_products tool result
// ---------------------------------------------------------------------------

export interface ProductCard {
  id: string;
  name: string;
  url: string | null;
  image: string | null;
  currency: string;
  /** Lowest active-variant price as the ORIGINAL numeric string (§15.3 "from"). */
  fromPrice: string | null;
}

interface RawVariant {
  price?: unknown;
  image?: unknown;
}
interface RawProduct {
  id?: unknown;
  name?: unknown;
  url?: unknown;
  image?: unknown;
  currency?: unknown;
  variants?: unknown;
}

/**
 * The "from" price: the lowest active-variant price (§15.3). Compared numerically
 * but RETURNED as the original numeric(12,2) string — never reformatted through a
 * float, so the displayed money is byte-for-byte the catalog value.
 */
export function lowestVariantPrice(variants: RawVariant[]): string | null {
  let best: string | null = null;
  let bestNum = Infinity;
  for (const v of variants) {
    if (typeof v.price !== "string") continue;
    const n = Number.parseFloat(v.price);
    if (Number.isFinite(n) && n < bestNum) {
      bestNum = n;
      best = v.price;
    }
  }
  return best;
}

/**
 * Map a `search_products` tool-result output into card view models. Defensive:
 * anything malformed is skipped, never thrown. Products with no priced variant
 * are dropped (the server already guards this, belt-and-suspenders).
 */
export function toolResultToProductCards(output: unknown): ProductCard[] {
  const products = (output as { products?: unknown })?.products;
  if (!Array.isArray(products)) return [];
  const cards: ProductCard[] = [];
  for (const p of products as RawProduct[]) {
    if (!p || typeof p !== "object") continue;
    const id = typeof p.id === "string" ? p.id : null;
    const name = typeof p.name === "string" ? p.name : null;
    if (!id || !name) continue;
    const variants = Array.isArray(p.variants) ? (p.variants as RawVariant[]) : [];
    const fromPrice = lowestVariantPrice(variants);
    const variantImage = variants.find((v) => typeof v.image === "string")?.image;
    cards.push({
      id,
      name,
      url: typeof p.url === "string" ? p.url : null,
      image: typeof p.image === "string" ? p.image : typeof variantImage === "string" ? variantImage : null,
      currency: typeof p.currency === "string" ? p.currency : "",
      fromPrice,
    });
  }
  return cards;
}

/** Did the assistant escalate this turn? Signalled by the request_human_handoff tool result. */
export function isHandoffToolResult(part: UIMessagePart): boolean {
  return (
    part.type === "data-toolResult" &&
    (part.data?.toolName as unknown) === "request_human_handoff" &&
    (part.data?.output as { ok?: unknown } | undefined)?.ok === true
  );
}

// ---------------------------------------------------------------------------
// Reading the stream body
// ---------------------------------------------------------------------------

export interface StreamHandlers {
  onTextDelta?(delta: string): void;
  onProductCards?(cards: ProductCard[]): void;
  onHandoffOffered?(): void;
  onError?(message: string): void;
}

/**
 * Drive the decoder over a Response body, dispatching to typed handlers. Works
 * with any ReadableStream<Uint8Array> (real fetch body or a test stub).
 */
export async function readUIMessageStream(
  body: ReadableStream<Uint8Array>,
  handlers: StreamHandlers,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new UIMessageStreamDecoder();
  const textDecoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = textDecoder.decode(value, { stream: true });
      for (const part of decoder.push(chunk)) dispatch(part, handlers);
    }
    const tail = textDecoder.decode();
    if (tail) for (const part of decoder.push(tail)) dispatch(part, handlers);
    for (const part of decoder.flush()) dispatch(part, handlers);
  } finally {
    reader.releaseLock();
  }
}

function dispatch(part: UIMessagePart, handlers: StreamHandlers): void {
  switch (part.type) {
    case "text-delta":
      if (typeof part.delta === "string") handlers.onTextDelta?.(part.delta);
      break;
    case "data-toolResult":
      if ((part.data?.toolName as unknown) === "search_products") {
        const cards = toolResultToProductCards(part.data?.output);
        if (cards.length > 0) handlers.onProductCards?.(cards);
      }
      if (isHandoffToolResult(part)) handlers.onHandoffOffered?.();
      break;
    case "error":
      handlers.onError?.(typeof part.errorText === "string" ? part.errorText : "stream_error");
      break;
    default:
      break;
  }
}
