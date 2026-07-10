/**
 * SPEC §14.6 — credential encryption at rest (the gap-closer).
 *
 * channel_connections.credentials and catalog_connections.credentials hold
 * SECRETS: bot tokens, Meta OAuth tokens, store consumer keys/secrets. They are
 * ENCRYPTED with AES-256-GCM under a deploy-injected master key
 * (CREDENTIAL_MASTER_KEY) — the DB never sees plaintext, and this module never
 * logs it.
 *
 * On-wire format (a single opaque string, storable in the jsonb column as a
 * JSON string scalar):
 *
 *     v1:base64( iv(12) | tag(16) | ciphertext(...) )
 *
 *  - `v1:` is a VERSION PREFIX for future key rotation / algorithm change: a
 *    later `v2:` can decrypt under a new key while `v1:` blobs still verify.
 *  - IV is a RANDOM 12 bytes per call (GCM's nonce — never reused under one key;
 *    randomBytes(12) makes reuse astronomically unlikely, and distinctness is
 *    asserted in the tests).
 *  - tag is GCM's 16-byte authentication tag: any tamper (flipped byte, wrong
 *    key, truncation) fails authentication on decrypt and throws — ciphertext is
 *    never returned unverified.
 *
 * Key: CREDENTIAL_MASTER_KEY is 32 bytes as 64 lowercase/uppercase hex chars. A
 * missing or wrong-length key throws a CLEAR error at call time (fail-closed) —
 * we never silently downgrade to weaker/plaintext storage.
 *
 * NOTE: nothing here logs, throws with, or otherwise embeds the plaintext or the
 * key in an error message.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/** AES-256 key length in bytes (256 bits). */
export const CREDENTIAL_KEY_BYTES = 32;
/** GCM nonce length in bytes (the recommended 96-bit IV). */
const IV_BYTES = 12;
/** GCM authentication tag length in bytes (128-bit). */
const TAG_BYTES = 16;
/** Current format version — bump when the key or algorithm changes. */
const VERSION = "v1";
const VERSION_PREFIX = `${VERSION}:`;

/** Raised for any credential-crypto failure. Its message never contains secrets. */
export class CredentialCryptoError extends Error {
  readonly code:
    | "key_missing"
    | "key_invalid"
    | "blob_invalid"
    | "version_unsupported"
    | "auth_failed";

  constructor(
    code: CredentialCryptoError["code"],
    message: string,
  ) {
    super(message);
    this.name = "CredentialCryptoError";
    this.code = code;
  }
}

export interface CredentialCryptoOptions {
  /**
   * Explicit 32-byte key (tests, rotation). When omitted the key is read from
   * `env.CREDENTIAL_MASTER_KEY` (64 hex chars). Accepts a Buffer or a hex string.
   */
  key?: Buffer | string;
  /** Env source for the master key; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

/**
 * Resolve + validate the 32-byte AES key. Throws a clear, secret-free error when
 * the key is absent or the wrong length.
 */
export function resolveCredentialKey(opts: CredentialCryptoOptions = {}): Buffer {
  if (opts.key !== undefined) {
    const key = typeof opts.key === "string" ? hexToBuffer(opts.key, "key") : opts.key;
    if (key.length !== CREDENTIAL_KEY_BYTES) {
      throw new CredentialCryptoError(
        "key_invalid",
        `credential key must be ${CREDENTIAL_KEY_BYTES} bytes, received ${key.length}`,
      );
    }
    return key;
  }
  const env = opts.env ?? process.env;
  const raw = env["CREDENTIAL_MASTER_KEY"]?.trim();
  if (!raw) {
    throw new CredentialCryptoError(
      "key_missing",
      "CREDENTIAL_MASTER_KEY is not set — a 32-byte (64 hex char) key is required to encrypt/decrypt credentials (§14.6)",
    );
  }
  const key = hexToBuffer(raw, "CREDENTIAL_MASTER_KEY");
  if (key.length !== CREDENTIAL_KEY_BYTES) {
    throw new CredentialCryptoError(
      "key_invalid",
      `CREDENTIAL_MASTER_KEY must be ${CREDENTIAL_KEY_BYTES} bytes (${CREDENTIAL_KEY_BYTES * 2} hex chars), decoded to ${key.length} bytes`,
    );
  }
  return key;
}

function hexToBuffer(hex: string, label: string): Buffer {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    throw new CredentialCryptoError(
      "key_invalid",
      `${label} must be an even-length hexadecimal string`,
    );
  }
  return Buffer.from(hex, "hex");
}

/**
 * Encrypt a JSON-serializable credentials object into the versioned blob string.
 * The object is JSON-stringified internally; callers pass the plaintext object
 * (e.g. `{ botToken: "..." }`), never a pre-serialized string.
 *
 * Returns `v1:base64(iv|tag|ciphertext)`. Deterministic-length preamble (12+16),
 * random IV per call.
 */
export function encryptCredential(
  plaintext: unknown,
  opts: CredentialCryptoOptions = {},
): string {
  const key = resolveCredentialKey(opts);
  let json: string;
  try {
    json = JSON.stringify(plaintext);
  } catch {
    throw new CredentialCryptoError(
      "blob_invalid",
      "credential plaintext is not JSON-serializable",
    );
  }
  if (json === undefined) {
    // JSON.stringify(undefined) === undefined — reject rather than store "".
    throw new CredentialCryptoError(
      "blob_invalid",
      "credential plaintext is undefined — pass an object/value to encrypt",
    );
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const packed = Buffer.concat([iv, tag, ciphertext]);
  return VERSION_PREFIX + packed.toString("base64");
}

/**
 * Decrypt a blob produced by encryptCredential back into the original object.
 * Throws CredentialCryptoError on a bad version, malformed base64/length, or a
 * failed authentication (tamper / wrong key) — it NEVER returns unverified data.
 *
 * The generic return type is a convenience for callers that know the shape; it
 * is unchecked at runtime (validate with zod at the boundary if untrusted).
 */
export function decryptCredential<T = Record<string, unknown>>(
  blob: string,
  opts: CredentialCryptoOptions = {},
): T {
  if (typeof blob !== "string" || !blob.startsWith(VERSION_PREFIX)) {
    throw new CredentialCryptoError(
      "version_unsupported",
      `credential blob is missing the ${VERSION} version prefix`,
    );
  }
  const key = resolveCredentialKey(opts);
  const b64 = blob.slice(VERSION_PREFIX.length);
  let packed: Buffer;
  try {
    packed = Buffer.from(b64, "base64");
  } catch {
    throw new CredentialCryptoError("blob_invalid", "credential blob is not valid base64");
  }
  if (packed.length < IV_BYTES + TAG_BYTES) {
    throw new CredentialCryptoError(
      "blob_invalid",
      "credential blob is too short to contain an IV and auth tag",
    );
  }
  const iv = packed.subarray(0, IV_BYTES);
  const tag = packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = packed.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  let json: string;
  try {
    json = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // GCM tag mismatch — tampered ciphertext/tag/iv or wrong key.
    throw new CredentialCryptoError(
      "auth_failed",
      "credential authentication failed — the blob was tampered with or the key is wrong",
    );
  }
  try {
    return JSON.parse(json) as T;
  } catch {
    throw new CredentialCryptoError(
      "blob_invalid",
      "decrypted credential payload is not valid JSON",
    );
  }
}

/**
 * True iff `blob` looks like an encryptCredential output (version prefix +
 * decodable envelope). Does NOT verify authentication — use to distinguish an
 * already-encrypted value from a stray plaintext, not as a security check.
 */
export function isEncryptedCredential(blob: unknown): blob is string {
  if (typeof blob !== "string" || !blob.startsWith(VERSION_PREFIX)) return false;
  const packed = Buffer.from(blob.slice(VERSION_PREFIX.length), "base64");
  return packed.length >= IV_BYTES + TAG_BYTES;
}

/** Constant-time equality for two blobs of equal length (rotation/dedup helpers). */
export function credentialBlobsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
