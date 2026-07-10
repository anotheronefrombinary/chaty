/**
 * @chaty/core/anon-token — the widget's server-minted identity token
 * (SPEC §17.2 / §14.1).
 *
 * Format:  anonId.exp.base64url(HMAC-SHA256(secret, `tenantId|anonId|exp`))
 *
 *   - anonId : url-safe random id (or a caller-supplied one, on renewal)
 *   - exp    : absolute expiry, unix seconds (decimal string)
 *   - sig    : HMAC over `tenantId|anonId|exp` — binds the token to ONE tenant,
 *              so a token minted for tenant A cannot be replayed against B
 *
 * The token is minted SERVER-SIDE only (after the §14.1 Turnstile gate) and
 * verified on every widget call — never generated in the browser. This module
 * is pure (no DB, no network): sign / verify / renew are the whole surface.
 *
 * Rotation (§17.2): signing always uses the CURRENT secret; verification
 * accepts the current OR the previous secret (ANON_TOKEN_SECRET_PREV, when
 * present), so an outstanding token renews seamlessly across a secret rotation.
 *
 * Renewal (§17.2): a token presented within its grace window re-mints with the
 * SAME anonId, so a mid-session expiry does NOT orphan the end_user — the
 * conversation and §14.3 memory survive. Beyond the grace window the caller
 * must re-mint a fresh identity through Turnstile.
 *
 * This module is exported from the package root barrel (@chaty/core) because
 * the package.json `exports` map is frozen — the integrator adds the
 * "./anon-token" subpath later.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Default token lifetime: 24h. Overridable per call. */
export const DEFAULT_ANON_TTL_SEC = 60 * 60 * 24;

/**
 * Default renewal grace AFTER expiry: 30 days. A token this stale still renews
 * with the same anonId (returning-customer memory survives), but a truly
 * abandoned token eventually falls out and forces a fresh Turnstile mint.
 */
export const DEFAULT_ANON_RENEWAL_GRACE_SEC = 60 * 60 * 24 * 30;

/** Hard ceiling on ttl/grace inputs (≈400 days) — bounds obviously-wrong values. */
const MAX_SEC = 60 * 60 * 24 * 400;

/** tenant_id is a uuid and thus `|`-free — safe as a signed-message segment. */
const tenantIdSchema = z.uuid();

/**
 * anonId is url-safe base64 / hex charset: `[A-Za-z0-9_-]`. Crucially it
 * contains neither `.` (the token separator) nor `|` (the message separator),
 * so parsing and signing are unambiguous.
 */
const ANON_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const anonIdSchema = z.string().regex(ANON_ID_REGEX);

const ttlSecSchema = z.number().int().min(1).max(MAX_SEC);
const graceSecSchema = z.number().int().min(0).max(MAX_SEC);

interface Secrets {
  current: string;
  prev?: string;
}

/**
 * Read the signing secrets from the environment at call time (never cached) so
 * process-level rotation and tests both take effect immediately. Fail CLOSED:
 * a missing/empty ANON_TOKEN_SECRET is a server misconfiguration, not an
 * invalid token — it throws rather than silently accepting everything.
 */
function getSecrets(): Secrets {
  const current = process.env.ANON_TOKEN_SECRET;
  if (!current || current.length === 0) {
    throw new Error(
      "@chaty/core/anon-token: ANON_TOKEN_SECRET is not set — cannot sign or verify widget tokens.",
    );
  }
  const prev = process.env.ANON_TOKEN_SECRET_PREV;
  return prev && prev.length > 0 ? { current, prev } : { current };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Generate a fresh 128-bit url-safe anonId. */
export function generateAnonId(): string {
  return randomBytes(16).toString("base64url");
}

/** The HMAC-SHA256 digest bytes over `tenantId|anonId|exp`. */
function digest(secret: string, tenantId: string, anonId: string, expStr: string): Buffer {
  return createHmac("sha256", secret)
    .update(`${tenantId}|${anonId}|${expStr}`)
    .digest();
}

/** Constant-time buffer equality (length mismatch → false, never throws). */
function constEq(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** base64url → Buffer, or null if it isn't decodable to a 32-byte SHA-256 digest. */
function decodeSig(sig: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(sig)) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(sig, "base64url");
  } catch {
    return null;
  }
  return buf.length === 32 ? buf : null;
}

/**
 * True iff `sig` is a valid HMAC over `tenantId|anonId|expStr` under the
 * current OR previous secret. `expStr` is the token's exp segment used
 * byte-for-byte (never re-serialized from a parsed number) so the verified
 * message is identical to the signed one.
 */
function verifySignature(
  tenantId: string,
  anonId: string,
  expStr: string,
  sig: string,
): boolean {
  const provided = decodeSig(sig);
  if (!provided) return false;
  const { current, prev } = getSecrets();
  if (constEq(digest(current, tenantId, anonId, expStr), provided)) return true;
  if (prev && constEq(digest(prev, tenantId, anonId, expStr), provided)) {
    return true;
  }
  return false;
}

/** Parse the exp segment to a positive integer, or null if malformed. */
function parseExp(expStr: string): number | null {
  if (!/^\d{1,15}$/.test(expStr)) return null;
  const n = Number(expStr);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export interface SignAnonTokenOptions {
  /** Preserve an existing identity (renewal). Generated when absent. */
  anonId?: string;
  /** Lifetime in seconds (default DEFAULT_ANON_TTL_SEC). */
  ttlSec?: number;
  /** Clock override in unix seconds — for tests / controlled clocks only. */
  now?: number;
}

/**
 * Mint a signed anon token for `tenantId`. Server-side only (post-Turnstile).
 * Returns `anonId.exp.sig`. Signs with the CURRENT secret.
 */
export function signAnonToken(
  tenantId: string,
  options: SignAnonTokenOptions = {},
): string {
  const tid = tenantIdSchema.parse(tenantId);
  const anonId = options.anonId
    ? anonIdSchema.parse(options.anonId)
    : generateAnonId();
  const ttl = ttlSecSchema.parse(options.ttlSec ?? DEFAULT_ANON_TTL_SEC);
  const base = options.now ?? nowSeconds();
  const expStr = String(base + ttl);
  const sig = digest(getSecrets().current, tid, anonId, expStr).toString(
    "base64url",
  );
  return `${anonId}.${expStr}.${sig}`;
}

export interface VerifyAnonTokenOptions {
  /** Clock override in unix seconds — for tests / controlled clocks only. */
  now?: number;
}

/**
 * Verify a token against `tenantId`. Returns `{ anonId }` iff the signature is
 * valid (current or previous secret) AND the token is unexpired; otherwise
 * null (invalid / tampered / expired / foreign-tenant claims). Signature is
 * checked BEFORE expiry: exp is only trustworthy once the HMAC proves it
 * wasn't forged.
 */
export function verifyAnonToken(
  tenantId: string,
  token: string,
  options: VerifyAnonTokenOptions = {},
): { anonId: string } | null {
  const tid = tenantIdSchema.safeParse(tenantId);
  if (!tid.success) return null;
  if (typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [anonId, expStr, sig] = parts as [string, string, string];
  if (!ANON_ID_REGEX.test(anonId)) return null;

  const exp = parseExp(expStr);
  if (exp === null) return null;

  if (!verifySignature(tid.data, anonId, expStr, sig)) return null;

  const now = options.now ?? nowSeconds();
  if (now >= exp) return null; // expired

  return { anonId };
}

export interface RenewAnonTokenOptions {
  /** New lifetime for the re-minted token (default DEFAULT_ANON_TTL_SEC). */
  ttlSec?: number;
  /** Grace after expiry within which renewal still preserves anonId. */
  graceSec?: number;
  /** Clock override in unix seconds — for tests / controlled clocks only. */
  now?: number;
}

export interface RenewedAnonToken {
  token: string;
  anonId: string;
  /** Absolute expiry of the new token, unix seconds. */
  exp: number;
}

/**
 * Renew a token, PRESERVING its anonId (SPEC §17.2). Succeeds when the
 * signature is valid (current OR previous secret) and `now` is within the
 * token's expiry PLUS the grace window — covering both a still-valid token and
 * one that expired mid-session. Re-mints under the CURRENT secret, so a token
 * signed with the previous secret migrates forward on renewal (seamless
 * rotation). Returns null when the signature is invalid or the grace window
 * has fully lapsed — the caller must then re-mint a fresh identity via
 * Turnstile.
 */
export function renewAnonToken(
  tenantId: string,
  token: string,
  options: RenewAnonTokenOptions = {},
): RenewedAnonToken | null {
  const tid = tenantIdSchema.safeParse(tenantId);
  if (!tid.success) return null;
  if (typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [anonId, expStr, sig] = parts as [string, string, string];
  if (!ANON_ID_REGEX.test(anonId)) return null;

  const exp = parseExp(expStr);
  if (exp === null) return null;

  if (!verifySignature(tid.data, anonId, expStr, sig)) return null;

  const now = options.now ?? nowSeconds();
  const grace = graceSecSchema.parse(
    options.graceSec ?? DEFAULT_ANON_RENEWAL_GRACE_SEC,
  );
  if (now >= exp + grace) return null; // beyond grace → fresh Turnstile required

  const ttl = ttlSecSchema.parse(options.ttlSec ?? DEFAULT_ANON_TTL_SEC);
  const newToken = signAnonToken(tid.data, { anonId, ttlSec: ttl, now });
  return { token: newToken, anonId, exp: now + ttl };
}
