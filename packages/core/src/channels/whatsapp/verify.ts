/**
 * WhatsApp / Meta webhook verification (SPEC §11.1, §14.6 / §17.7).
 *
 * Two independent, APP-LEVEL secrets (one Meta app serves every tenant's number,
 * so these are platform env values, NOT per-connection credentials):
 *
 *  1. GET challenge — Meta verifies the callback URL once with
 *       ?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=<nonce>
 *     We compare hub.verify_token (constant-time) against WHATSAPP_VERIFY_TOKEN
 *     and, on a match, echo hub.challenge verbatim.
 *
 *  2. POST signature — every event delivery carries
 *       X-Hub-Signature-256: sha256=<hex>
 *     an HMAC-SHA256 of the RAW request body keyed by the Meta app secret
 *     (WHATSAPP_APP_SECRET). We recompute and constant-time compare. The HMAC key
 *     does NOT depend on the body, so the signature is verified BEFORE the payload
 *     is trusted/parsed — an unsigned or tampered delivery is rejected with zero
 *     side effects.
 *
 * All comparisons are timing-safe. Nothing here logs a secret.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookVerification } from "../types";

/** The Meta signature header (lowercased — Headers are case-insensitive). */
export const WHATSAPP_SIGNATURE_HEADER = "x-hub-signature-256";
const SIGNATURE_PREFIX = "sha256=";

/** App-level verify token for the GET handshake (Meta dashboard ↔ env). */
export function whatsappVerifyToken(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const t = env.WHATSAPP_VERIFY_TOKEN?.trim();
  return t ? t : undefined;
}

/** App-level Meta app secret for X-Hub-Signature-256 HMAC. */
export function whatsappAppSecret(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const s = env.WHATSAPP_APP_SECRET?.trim();
  return s ? s : undefined;
}

/** Constant-time string compare that never throws on length mismatch. */
function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export interface WhatsAppChallengeQuery {
  ["hub.mode"]?: string | undefined;
  ["hub.verify_token"]?: string | undefined;
  ["hub.challenge"]?: string | undefined;
}

/**
 * Verify the GET verification handshake. On success returns the challenge to echo
 * back (the route responds 200 text/plain with exactly this value). A missing
 * configured token, a wrong mode, or a mismatched verify_token is a typed reject.
 */
export function verifyWhatsAppChallenge(
  query: WhatsAppChallengeQuery,
  opts: { verifyToken: string | undefined },
): WebhookVerification {
  if (!opts.verifyToken) {
    return { ok: false, reason: "not_configured" };
  }
  const mode = query["hub.mode"];
  const token = query["hub.verify_token"];
  const challenge = query["hub.challenge"];
  if (mode !== "subscribe") {
    return { ok: false, reason: "bad_mode" };
  }
  if (typeof token !== "string" || !safeEqual(token, opts.verifyToken)) {
    return { ok: false, reason: "bad_verify_token" };
  }
  if (typeof challenge !== "string") {
    return { ok: false, reason: "no_challenge" };
  }
  return { ok: true, challengeResponse: challenge };
}

/**
 * Verify X-Hub-Signature-256 over the raw body. Returns true iff the recomputed
 * HMAC matches (constant-time). A missing/malformed header or a mismatch → false.
 * The caller supplies the app secret (fail-closed when unset upstream).
 */
export function verifyWhatsAppSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  opts: { appSecret: string },
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith(SIGNATURE_PREFIX)) return false;
  const provided = signatureHeader.slice(SIGNATURE_PREFIX.length);
  // Reject non-hex early (hex compare below is length-sensitive anyway).
  if (!/^[0-9a-f]+$/i.test(provided)) return false;
  const expected = createHmac("sha256", opts.appSecret).update(rawBody, "utf8").digest("hex");
  return safeEqual(provided.toLowerCase(), expected);
}
