/**
 * MockChannelAdapter — an in-memory ChannelAdapter for tests (§11.1). NOT a
 * concrete platform adapter: it verifies via a shared secret, parses a trivial
 * `{ from, text }` body, and records sends into an array instead of making an
 * HTTP call. Lets the registry, dispatcher, and webhook wiring be exercised end
 * to end without any live credential or network.
 */
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelPlatform,
  ChannelSendResult,
  ChannelWebhookRequest,
  NormalizedInbound,
  WebhookVerification,
} from "./types";

export interface MockSentMessage {
  connectionId: string;
  externalUserId: string;
  text: string;
}

export interface MockChannelAdapterOptions {
  platform?: ChannelPlatform;
  /** Header value verifyWebhook requires under `x-mock-secret`. */
  secret?: string;
  /** When set, sendMessage returns this failure instead of succeeding. */
  failSendWith?: string;
}

export class MockChannelAdapter implements ChannelAdapter {
  readonly platform: ChannelPlatform;
  private readonly secret: string;
  private readonly failSendWith: string | undefined;
  /** Every sendMessage call, in order — assert against this in tests. */
  readonly sent: MockSentMessage[] = [];

  constructor(opts: MockChannelAdapterOptions = {}) {
    this.platform = opts.platform ?? "telegram";
    this.secret = opts.secret ?? "mock-secret";
    this.failSendWith = opts.failSendWith;
  }

  verifyWebhook(req: ChannelWebhookRequest): WebhookVerification {
    // GET challenge echo (mirrors Meta's hub.challenge handshake).
    if (req.method === "GET") {
      const challenge = req.query["challenge"];
      return challenge !== undefined
        ? { ok: true, challengeResponse: challenge }
        : { ok: false, reason: "no_challenge" };
    }
    const provided = req.headers["x-mock-secret"];
    return provided === this.secret ? { ok: true } : { ok: false, reason: "bad_secret" };
  }

  parseInbound(body: unknown): NormalizedInbound[] {
    if (body === null || typeof body !== "object") return [];
    const b = body as Record<string, unknown>;
    const from = b["from"];
    const text = b["text"];
    if (typeof from !== "string" || typeof text !== "string") return [];
    return [
      {
        externalUserId: from,
        text,
        ...(typeof b["name"] === "string" ? { displayName: b["name"] as string } : {}),
      },
    ];
  }

  async sendMessage(
    conn: ChannelConnection,
    externalUserId: string,
    text: string,
  ): Promise<ChannelSendResult> {
    if (this.failSendWith !== undefined) {
      return { ok: false, error: this.failSendWith };
    }
    this.sent.push({ connectionId: conn.id, externalUserId, text });
    return { ok: true, externalMessageId: `mock-${this.sent.length}` };
  }
}
