/**
 * WhatsAppChannelAdapter — the SPEC §11.1 ChannelAdapter for WhatsApp Business
 * Cloud API (Meta). Implements the foundation's ChannelAdapter contract so the
 * registry, dispatcher, and webhook wiring treat it like any other channel:
 *
 *   verifyWebhook  GET  → Meta hub.challenge handshake (WHATSAPP_VERIFY_TOKEN)
 *                  POST → X-Hub-Signature-256 HMAC over the raw body (app secret)
 *   parseInbound   Cloud webhook body → NormalizedInbound[]
 *   sendMessage    Graph API POST /{phone_number_id}/messages with the
 *                  connection's DECRYPTED access token (via the injectable client)
 *
 * CREDENTIAL-GATED (§14.6): the access token + phone_number_id live in the
 * connection's DECRYPTED `credentials` (never here, never logged). A connection
 * missing either is a clean failed-send, not a crash.
 *
 * ⚠️ DORMANT: WhatsApp is not launchable until the founder clears (a) Meta App
 * Review + Business Verification and (b) the 2026-01-15 general-purpose-AI-chatbot
 * policy (docs/ops/meta-review.md §1). This adapter is built correct and tested
 * behind a mock Graph client; it must stay unregistered/unreachable in prod until
 * that gate lifts.
 */
import { z } from "zod";
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelSendResult,
  ChannelWebhookRequest,
  NormalizedInbound,
  WebhookVerification,
} from "../types";
import {
  DEFAULT_GRAPH_API_VERSION,
  HttpWhatsAppGraphClient,
  type WhatsAppFetchLike,
  type WhatsAppGraphClient,
} from "./client";
import { parseWhatsAppInbound } from "./parse";
import {
  WHATSAPP_SIGNATURE_HEADER,
  verifyWhatsAppChallenge,
  verifyWhatsAppSignature,
  whatsappAppSecret,
  whatsappVerifyToken,
} from "./verify";

/**
 * Shape of the DECRYPTED WhatsApp connection credentials the connect-flow stores
 * (agent F contract): the tenant supplies { accessToken, phoneNumberId }. The
 * phone_number_id is ALSO mirrored into channel_connections.external_ref so the
 * inbound webhook can resolve the connection by it; the token lives only here.
 */
export const whatsappCredentialsSchema = z.object({
  accessToken: z.string().min(1),
  phoneNumberId: z.string().min(1),
});
export type WhatsAppCredentials = z.infer<typeof whatsappCredentialsSchema>;

export interface WhatsAppChannelAdapterOptions {
  /** Injected Graph client (tests pass a mock). Default: HttpWhatsAppGraphClient. */
  client?: WhatsAppGraphClient;
  /** Graph API version for the default client (env WHATSAPP_GRAPH_VERSION upstream). */
  apiVersion?: string;
  /** Injected fetch for the default client (tests). */
  fetchImpl?: WhatsAppFetchLike;
  /** Graph base URL for the default client (tests). */
  baseUrl?: string;
}

export class WhatsAppChannelAdapter implements ChannelAdapter {
  readonly platform = "whatsapp" as const;
  private readonly client: WhatsAppGraphClient;

  constructor(opts: WhatsAppChannelAdapterOptions = {}) {
    this.client =
      opts.client ??
      new HttpWhatsAppGraphClient({
        apiVersion: opts.apiVersion ?? DEFAULT_GRAPH_API_VERSION,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
      });
  }

  /**
   * GET → verify the Meta challenge (verify_token from env, echo hub.challenge).
   * POST → verify X-Hub-Signature-256 (app secret from env) over the raw body.
   * Both secrets are app-level (one Meta app for all tenants), read from req.env;
   * req.connection is intentionally unused here.
   */
  verifyWebhook(req: ChannelWebhookRequest): WebhookVerification {
    const env = req.env ?? process.env;
    if (req.method.toUpperCase() === "GET") {
      return verifyWhatsAppChallenge(req.query, { verifyToken: whatsappVerifyToken(env) });
    }
    const appSecret = whatsappAppSecret(env);
    if (!appSecret) return { ok: false, reason: "not_configured" };
    const header = req.headers[WHATSAPP_SIGNATURE_HEADER];
    const ok = verifyWhatsAppSignature(req.rawBody, header ?? undefined, { appSecret });
    return ok ? { ok: true } : { ok: false, reason: "bad_signature" };
  }

  parseInbound(body: unknown): NormalizedInbound[] {
    return parseWhatsAppInbound(body);
  }

  /**
   * Reply to `externalUserId` (a wa_id) on `conn`. The FROM number and token come
   * from the connection's decrypted credentials. A support reply always answers a
   * message that just arrived, so it is within the 24h window (§11.1); if Meta
   * still rejects it as out-of-window (code 131047), we surface a clear failure
   * (`outside_24h_window`) instead of crashing — proactive messaging outside the
   * window would need approved templates, which are out of scope here.
   */
  async sendMessage(
    conn: ChannelConnection,
    externalUserId: string,
    text: string,
  ): Promise<ChannelSendResult> {
    const parsed = whatsappCredentialsSchema.safeParse(conn.credentials);
    if (!parsed.success) {
      return { ok: false, error: "missing_credentials" };
    }
    const { accessToken, phoneNumberId } = parsed.data;
    const res = await this.client.sendText({
      phoneNumberId,
      accessToken,
      to: externalUserId,
      body: text,
    });
    if (res.ok) {
      return { ok: true, ...(res.messageId !== undefined ? { externalMessageId: res.messageId } : {}) };
    }
    // Whole-branch review item 3: thread the Graph client's numeric errorCode
    // (e.g. 190 = invalid/expired token) through into ChannelSendResult — the
    // webhook dispatch layer uses it to flip the connection to needs_reauth.
    if (res.outsideWindow) {
      return {
        ok: false,
        error: "outside_24h_window",
        ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
      };
    }
    return {
      ok: false,
      ...(res.error !== undefined ? { error: res.error } : {}),
      ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
    };
  }
}
