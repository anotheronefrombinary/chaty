/**
 * WhatsApp Business Cloud API — the outbound Graph client (SPEC §11.1, Meta).
 *
 * The adapter's sendMessage() replies to a customer by POSTing to
 *   {graphBase}/{apiVersion}/{phone_number_id}/messages
 * with the connection's DECRYPTED access token in `Authorization: Bearer`.
 *
 * Everything network-facing goes through the INJECTABLE `WhatsAppGraphClient`
 * port so the whole adapter is testable with a mock — no live credential, no
 * HTTP. `HttpWhatsAppGraphClient` is the real transport (injectable fetch,
 * mirroring core's HttpTelegramApi). It is BEST-EFFORT: a delivery failure
 * returns { ok:false, error } and NEVER throws (channel-gated like OpenAI — a
 * missing/expired token is a clean failed-send, not a crash).
 *
 * 24-HOUR WINDOW (§11.1): WhatsApp only allows free-form business replies within
 * 24h of the customer's last inbound. For SUPPORT replies (we answer a message
 * that just arrived) this is inherently satisfied. If Meta still rejects the send
 * with error code 131047 ("more than 24 hours have passed since the customer last
 * replied"), the client surfaces it as { ok:false, outsideWindow:true } so the
 * caller can degrade gracefully instead of crashing. Proactive/outbound messaging
 * outside the window needs pre-approved templates — explicitly out of scope here.
 */

/** Meta error code: 24h customer-service window has elapsed → template required. */
export const WHATSAPP_WINDOW_ERROR_CODE = 131047;

/** Graph API version. context7-verified current is v25.0 (2026-07); override via env WHATSAPP_GRAPH_VERSION. */
export const DEFAULT_GRAPH_API_VERSION = "v25.0";

/** Default Graph host. */
export const DEFAULT_GRAPH_BASE_URL = "https://graph.facebook.com";

/** Minimal fetch shape so tests inject a fake without DOM lib types (mirrors FetchLike). */
export type WhatsAppFetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface WhatsAppSendTextParams {
  /** The business phone number id the reply is sent FROM (path segment). */
  phoneNumberId: string;
  /** DECRYPTED access token for that number (Authorization: Bearer). */
  accessToken: string;
  /** Recipient's WhatsApp id (wa_id / phone, digits — no leading +required). */
  to: string;
  /** Message body. */
  body: string;
  /** Enable link preview (default false — support replies rarely need it). */
  previewUrl?: boolean;
}

export interface WhatsAppSendResult {
  ok: boolean;
  /** wamid of the accepted message, when ok. */
  messageId?: string;
  /** Human-readable failure (never contains the token). */
  error?: string;
  /** Meta's numeric error code, when the Graph API returned one. */
  errorCode?: number;
  /** True iff the failure was the 24h-window rejection (code 131047). */
  outsideWindow?: boolean;
}

/** The outbound port the adapter depends on — real impl or a test mock. */
export interface WhatsAppGraphClient {
  sendText(params: WhatsAppSendTextParams): Promise<WhatsAppSendResult>;
}

export interface HttpWhatsAppGraphClientOptions {
  /** default https://graph.facebook.com */
  baseUrl?: string;
  /** default DEFAULT_GRAPH_API_VERSION (env WHATSAPP_GRAPH_VERSION wins upstream). */
  apiVersion?: string;
  /** injected for tests; defaults to global fetch. */
  fetchImpl?: WhatsAppFetchLike;
}

/**
 * Shape of a Graph API error envelope:
 *   { "error": { "message": "...", "code": 131047, "error_data": {...} } }
 */
interface GraphErrorEnvelope {
  error?: { message?: string; code?: number; type?: string };
  messages?: Array<{ id?: string }>;
}

export class HttpWhatsAppGraphClient implements WhatsAppGraphClient {
  private readonly baseUrl: string;
  private readonly apiVersion: string;
  private readonly fetchImpl: WhatsAppFetchLike;

  constructor(opts: HttpWhatsAppGraphClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_GRAPH_BASE_URL).replace(/\/+$/, "");
    this.apiVersion = opts.apiVersion ?? DEFAULT_GRAPH_API_VERSION;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as WhatsAppFetchLike);
  }

  async sendText(params: WhatsAppSendTextParams): Promise<WhatsAppSendResult> {
    const url = `${this.baseUrl}/${this.apiVersion}/${encodeURIComponent(params.phoneNumberId)}/messages`;
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: params.to,
      type: "text",
      text: { preview_url: params.previewUrl ?? false, body: params.body },
    };
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // NB: the token is a request-scoped header only — never logged.
          authorization: `Bearer ${params.accessToken}`,
        },
        body: JSON.stringify(payload),
      });
      const raw = await res.text();
      let parsed: GraphErrorEnvelope = {};
      try {
        parsed = raw ? (JSON.parse(raw) as GraphErrorEnvelope) : {};
      } catch {
        /* non-JSON body */
      }
      if (!res.ok || parsed.error) {
        const code = parsed.error?.code;
        const outsideWindow = code === WHATSAPP_WINDOW_ERROR_CODE;
        return {
          ok: false,
          error: parsed.error?.message ?? `HTTP ${res.status}`,
          ...(code !== undefined ? { errorCode: code } : {}),
          ...(outsideWindow ? { outsideWindow: true } : {}),
        };
      }
      const messageId = parsed.messages?.[0]?.id;
      return { ok: true, ...(messageId !== undefined ? { messageId } : {}) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
