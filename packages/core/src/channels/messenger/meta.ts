/**
 * Shared Meta (Messenger + Instagram DM) channel primitives — SPEC §11.1
 * ("Messenger + Instagram DM: one Meta app for both").
 *
 * Both platforms ride ONE Meta app and ONE shared webhook URL: Meta posts every
 * page/IG-account event for the app to a single callback, verified with the app
 * secret (an app-level HMAC), then routed to a tenant by the page/IG id in the
 * payload. The two platforms differ only in the top-level `object`
 * discriminator ("page" vs "instagram") and the platform label; everything else
 * — signature verification, the messaging event shape, the Graph send call — is
 * identical. So a single `MetaChannelAdapter` (parameterized by platform +
 * expected object) serves both; messenger/index.ts and instagram/index.ts each
 * construct one instance.
 *
 * DORMANT (per scope): this adapter is built correct but not launchable until
 * Meta Business Verification + App Review grant `pages_messaging` /
 * `instagram_manage_messages`, and each tenant connects via OAuth (page/IG
 * selection) so a page access token exists. With no META_APP_SECRET / no stored
 * connection every path is a clean no-op / failed-verification, never a crash.
 *
 * §14.6: `connection.credentials` here is ALREADY DECRYPTED (the resolver did
 * it). This module never logs the page access token nor embeds it in an error.
 *
 * Live HTTP goes through an INJECTABLE `MetaGraphClient` so the whole adapter is
 * testable against a mock with no network and no real credential.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
  ChannelAdapter,
  ChannelConnection,
  ChannelPlatform,
  ChannelSendResult,
  ChannelWebhookRequest,
  InboundAttachment,
  NormalizedInbound,
  WebhookVerification,
} from "../types";

// ---------------------------------------------------------------------------
// Constants + env
// ---------------------------------------------------------------------------

/** Graph API host for page-connected Messenger + Instagram messaging. */
export const META_GRAPH_BASE = "https://graph.facebook.com";
/** Default Graph API version; override with META_GRAPH_VERSION (Meta rotates these). */
export const DEFAULT_GRAPH_VERSION = "v21.0";

/** The Meta app secret (app-level, shared by both platforms), null when unset (DORMANT). */
export function metaAppSecret(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.META_APP_SECRET?.trim();
  return v ? v : null;
}

/** The GET-handshake verify token (app-level), null when unset. */
export function metaVerifyToken(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.META_WEBHOOK_VERIFY_TOKEN?.trim();
  return v ? v : null;
}

/** The Graph API version to call — validated `vNN.N`, else the pinned default. */
export function metaGraphVersion(env: Record<string, string | undefined> = process.env): string {
  const v = env.META_GRAPH_VERSION?.trim();
  return v && /^v\d+\.\d+$/.test(v) ? v : DEFAULT_GRAPH_VERSION;
}

// ---------------------------------------------------------------------------
// Webhook verification (app-level — no connection needed)
// ---------------------------------------------------------------------------

/**
 * Verify Meta's `X-Hub-Signature-256` over the RAW request body: it is
 * `sha256=<hex(hmac_sha256(appSecret, rawBody))>`. Constant-time compared. A
 * missing header/secret or any mismatch is `false` — the caller rejects.
 *
 * NOTE (mirrored in apps/web/src/app/webhooks/meta/_lib.ts): the web route is
 * the real HTTP gate and re-verifies from env before trusting the body; this
 * copy satisfies the ChannelAdapter contract and the adapter's own tests. Both
 * use the identical standard HMAC — keep them in sync.
 */
export function verifyMetaSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const expected = "sha256=" + createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface MetaChallengeResult {
  ok: boolean;
  challengeResponse?: string;
  reason?: string;
}

/**
 * Verify the GET subscription handshake: `hub.mode=subscribe` +
 * `hub.verify_token` matching the app's configured token → echo `hub.challenge`
 * back verbatim (Meta expects the raw challenge string, 200). Any mismatch is a
 * typed failure the route turns into a 403.
 */
export function verifyMetaChallenge(
  query: Record<string, string | undefined>,
  verifyToken: string | null,
): MetaChallengeResult {
  const mode = query["hub.mode"];
  const token = query["hub.verify_token"];
  const challenge = query["hub.challenge"];
  if (mode !== "subscribe") return { ok: false, reason: "bad_mode" };
  if (!verifyToken || token !== verifyToken) return { ok: false, reason: "bad_verify_token" };
  if (challenge === undefined) return { ok: false, reason: "no_challenge" };
  return { ok: true, challengeResponse: challenge };
}

// ---------------------------------------------------------------------------
// Credentials (the connect-flow contract for agent F)
// ---------------------------------------------------------------------------

/**
 * DECRYPTED credential shape stored (encrypted, §14.6) in
 * channel_connections.credentials for a Meta connection. Agent F's OAuth
 * connect flow (page/IG account selection) writes this via encryptCredential:
 *
 *   - `pageId`          the connected Facebook Page id (for reference/logging).
 *   - `pageAccessToken` the long-lived Page access token used to send replies.
 *   - `igId`            (instagram only) the Instagram Professional account id.
 *
 * channel_connections.external_ref MUST equal the id Meta puts in the webhook
 * `entry[].id` so the shared webhook can route to this connection:
 *   messenger → external_ref = pageId ;  instagram → external_ref = igId.
 * Sends always use `pageAccessToken` against the Graph `/me/messages` endpoint
 * (the token identifies the actor), for BOTH platforms.
 */
export const metaChannelCredentialsSchema = z.object({
  pageId: z.string().min(1),
  pageAccessToken: z.string().min(1),
  igId: z.string().min(1).optional(),
});
export type MetaChannelCredentials = z.infer<typeof metaChannelCredentialsSchema>;

// ---------------------------------------------------------------------------
// Injectable Graph client (the only live-HTTP surface)
// ---------------------------------------------------------------------------

export interface MetaSendArgs {
  /** DECRYPTED page access token (never logged). */
  pageAccessToken: string;
  /** PSID (messenger) or IGSID (instagram) — the webhook sender.id. */
  recipientId: string;
  text: string;
  platform: ChannelPlatform;
}

export interface MetaGraphClient {
  sendText(args: MetaSendArgs): Promise<ChannelSendResult>;
}

export interface MetaGraphClientOptions {
  fetchImpl?: typeof fetch;
  graphVersion?: string;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
}

/**
 * The default fetch-based Graph client. POSTs to `/{version}/me/messages` with
 * the page token as a query param (Graph convention) and a JSON body:
 *   { recipient: { id }, message: { text }, messaging_type?: "RESPONSE" }
 * `messaging_type: RESPONSE` is required by Messenger (a reply within the 24h
 * window, §11.1); Instagram messaging does not use it. Errors never include the
 * URL (which carries the token) — only the Graph error code/message.
 */
export function createMetaGraphClient(opts: MetaGraphClientOptions = {}): MetaGraphClient {
  const env = opts.env ?? process.env;
  const doFetch: typeof fetch = opts.fetchImpl ?? fetch;
  const version = opts.graphVersion ?? metaGraphVersion(env);
  const base = (opts.baseUrl ?? META_GRAPH_BASE).replace(/\/+$/, "");
  return {
    async sendText(args: MetaSendArgs): Promise<ChannelSendResult> {
      const url = `${base}/${version}/me/messages?access_token=${encodeURIComponent(args.pageAccessToken)}`;
      const body: Record<string, unknown> = {
        recipient: { id: args.recipientId },
        message: { text: args.text },
      };
      if (args.platform === "messenger") body.messaging_type = "RESPONSE";

      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (err) {
        return { ok: false, error: `network_error: ${errText(err)}` };
      }

      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        /* body may be empty / non-JSON */
      }
      if (!res.ok) {
        const code = extractGraphErrorCode(json);
        return {
          ok: false,
          error: extractGraphError(json) ?? `http_${res.status}`,
          ...(code !== undefined ? { errorCode: code } : {}),
        };
      }
      const messageId = isRecord(json) && typeof json.message_id === "string" ? json.message_id : undefined;
      return messageId !== undefined ? { ok: true, externalMessageId: messageId } : { ok: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Inbound parsing (page / IG messaging webhook → normalized)
// ---------------------------------------------------------------------------

/** One webhook entry's normalized messages, keyed by the entry id (page/IG id). */
export interface MetaEntryInbound {
  /** entry[].id — messenger page_id or instagram account id; the connection's external_ref. */
  pageId: string;
  messages: NormalizedInbound[];
}

/**
 * Parse a page/IG messaging webhook body into per-entry normalized messages.
 * Filters to the expected `object` (so a messenger adapter never consumes an IG
 * delivery and vice versa) and skips everything that is not an actionable
 * inbound message: echoes of our own sends (`message.is_echo`), delivery/read
 * receipts, and postbacks (v1 handles text + attachment messages).
 */
export function parseMetaEntries(body: unknown, expectedObject: "page" | "instagram"): MetaEntryInbound[] {
  if (!isRecord(body) || body.object !== expectedObject) return [];
  const entries = Array.isArray(body.entry) ? body.entry : [];
  const out: MetaEntryInbound[] = [];
  for (const entryRaw of entries) {
    if (!isRecord(entryRaw)) continue;
    const pageId = toIdString(entryRaw.id);
    if (pageId === undefined) continue;
    const events = Array.isArray(entryRaw.messaging) ? entryRaw.messaging : [];
    const messages: NormalizedInbound[] = [];
    for (const ev of events) {
      const inbound = normalizeEvent(ev);
      if (inbound) messages.push(inbound);
    }
    out.push({ pageId, messages });
  }
  return out;
}

function normalizeEvent(ev: unknown): NormalizedInbound | null {
  if (!isRecord(ev) || !isRecord(ev.message)) return null; // not a message event
  const message = ev.message;
  if (message.is_echo === true) return null; // our own outbound, echoed back
  const sender = isRecord(ev.sender) ? ev.sender : undefined;
  const senderId = sender ? toIdString(sender.id) : undefined;
  if (senderId === undefined) return null;

  const text = typeof message.text === "string" ? message.text : "";
  const attachments = parseAttachments(message.attachments);
  if (text === "" && attachments.length === 0) return null; // nothing actionable

  const mid = toIdString(message.mid);
  const inbound: NormalizedInbound = { externalUserId: senderId, text };
  if (attachments.length > 0) inbound.attachments = attachments;
  if (mid !== undefined) inbound.externalMessageId = mid;
  return inbound;
}

function parseAttachments(raw: unknown): InboundAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: InboundAttachment[] = [];
  for (const a of raw) {
    if (!isRecord(a)) continue;
    const type = typeof a.type === "string" ? a.type : "file";
    const att: InboundAttachment = { type };
    const payload = isRecord(a.payload) ? a.payload : undefined;
    const url = payload ? toIdString(payload.url) : undefined;
    if (url !== undefined) att.url = url;
    out.push(att);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The adapter (implements the ChannelAdapter contract for both platforms)
// ---------------------------------------------------------------------------

export interface MetaChannelAdapterOptions {
  /** "messenger" | "instagram". */
  platform: ChannelPlatform;
  /** The webhook `object` this platform arrives under: "page" | "instagram". */
  webhookObject: "page" | "instagram";
  /** Injected Graph client (default: fetch-based). */
  client?: MetaGraphClient;
  env?: Record<string, string | undefined>;
}

export class MetaChannelAdapter implements ChannelAdapter {
  readonly platform: ChannelPlatform;
  readonly webhookObject: "page" | "instagram";
  private readonly client: MetaGraphClient;
  private readonly env: Record<string, string | undefined>;

  constructor(opts: MetaChannelAdapterOptions) {
    this.platform = opts.platform;
    this.webhookObject = opts.webhookObject;
    this.env = opts.env ?? process.env;
    this.client = opts.client ?? createMetaGraphClient({ env: this.env });
  }

  /**
   * App-level verification: GET → challenge echo; POST → X-Hub-Signature-256.
   * Reads the app secret / verify token from `req.env` (falling back to the
   * adapter's env) — no per-connection credential is involved.
   */
  verifyWebhook(req: ChannelWebhookRequest): WebhookVerification {
    const env = req.env ?? this.env;
    if (req.method.toUpperCase() === "GET") {
      const r = verifyMetaChallenge(req.query, metaVerifyToken(env));
      if (r.ok && r.challengeResponse !== undefined) {
        return { ok: true, challengeResponse: r.challengeResponse };
      }
      return { ok: false, reason: r.reason ?? "challenge_failed" };
    }
    const secret = metaAppSecret(env);
    if (!secret) return { ok: false, reason: "app_secret_missing" };
    const sig = headerValue(req.headers, "x-hub-signature-256");
    return verifyMetaSignature(req.rawBody, sig, secret)
      ? { ok: true }
      : { ok: false, reason: "bad_signature" };
  }

  /** Flat normalized messages for this platform's `object` (ChannelAdapter contract). */
  parseInbound(body: unknown): NormalizedInbound[] {
    return parseMetaEntries(body, this.webhookObject).flatMap((e) => e.messages);
  }

  /** Per-entry normalized messages — the shared webhook route resolves a connection per entry id. */
  parseEntries(body: unknown): MetaEntryInbound[] {
    return parseMetaEntries(body, this.webhookObject);
  }

  /** Send `text` to `externalUserId` via the Graph API using the DECRYPTED page token. */
  async sendMessage(
    conn: ChannelConnection,
    externalUserId: string,
    text: string,
  ): Promise<ChannelSendResult> {
    const parsed = metaChannelCredentialsSchema.safeParse(conn.credentials);
    if (!parsed.success) return { ok: false, error: "invalid_credentials" };
    return this.client.sendText({
      pageAccessToken: parsed.data.pageAccessToken,
      recipientId: externalUserId,
      text,
      platform: this.platform,
    });
  }
}

// ---------------------------------------------------------------------------
// helpers (secret-free)
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Coerce a webhook id/url field (string or number) to a non-empty string, else undefined. */
function toIdString(v: unknown): string | undefined {
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

function headerValue(
  headers: Record<string, string | null | undefined>,
  name: string,
): string | null {
  const direct = headers[name];
  if (direct !== undefined && direct !== null) return direct;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && v !== undefined && v !== null) return v;
  }
  return null;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Pull a compact, secret-free error string out of a Graph error envelope. */
function extractGraphError(json: unknown): string | undefined {
  if (!isRecord(json) || !isRecord(json.error)) return undefined;
  const e = json.error;
  const parts: string[] = [];
  if (typeof e.code === "number") parts.push(`code=${e.code}`);
  if (typeof e.error_subcode === "number") parts.push(`subcode=${e.error_subcode}`);
  if (typeof e.message === "string") parts.push(e.message);
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/**
 * Pull the RAW numeric Graph error code out of an error envelope (item 3) —
 * separate from extractGraphError's human-readable "code=190 ..." string so
 * the webhook dispatch layer can compare it (e.g. === 190) without parsing text.
 */
function extractGraphErrorCode(json: unknown): number | undefined {
  if (!isRecord(json) || !isRecord(json.error)) return undefined;
  return typeof json.error.code === "number" ? json.error.code : undefined;
}
