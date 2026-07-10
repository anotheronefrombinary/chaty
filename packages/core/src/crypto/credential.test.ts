/**
 * §14.6 credential-crypto unit tests — pure (no DB, no env dependency: every
 * case passes an explicit key). Covers the four properties the brief names:
 * round-trip, tamper → auth failure, wrong key → failure, distinct IV per call.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CredentialCryptoError,
  CREDENTIAL_KEY_BYTES,
  credentialBlobsEqual,
  decryptCredential,
  encryptCredential,
  isEncryptedCredential,
  resolveCredentialKey,
} from "./credential";

const KEY = randomBytes(CREDENTIAL_KEY_BYTES);
const KEY_HEX = KEY.toString("hex");
const OTHER_KEY = randomBytes(CREDENTIAL_KEY_BYTES);

const opts = { key: KEY } as const;

describe("encrypt/decrypt round-trip", () => {
  it("recovers a credentials object exactly", () => {
    const creds = { botToken: "123456:AAABBBccc", extra: { nested: true }, n: 7 };
    const blob = encryptCredential(creds, opts);
    expect(blob.startsWith("v1:")).toBe(true);
    expect(decryptCredential(blob, opts)).toEqual(creds);
  });

  it("accepts a hex-string key too", () => {
    const blob = encryptCredential({ a: 1 }, { key: KEY_HEX });
    expect(decryptCredential(blob, { key: KEY_HEX })).toEqual({ a: 1 });
  });

  it("handles unicode + large payloads", () => {
    const creds = { note: "გამარჯობა 🛒", token: "x".repeat(5000) };
    const blob = encryptCredential(creds, opts);
    expect(decryptCredential(blob, opts)).toEqual(creds);
  });

  it("never embeds the plaintext in the blob", () => {
    const blob = encryptCredential({ secret: "SUPERSECRET" }, opts);
    expect(blob).not.toContain("SUPERSECRET");
  });
});

describe("distinct IV per call", () => {
  it("produces a different ciphertext each call for the same input", () => {
    const creds = { botToken: "same-input" };
    const blobs = new Set(Array.from({ length: 20 }, () => encryptCredential(creds, opts)));
    // 20 encryptions of identical plaintext → 20 distinct blobs (random IV).
    expect(blobs.size).toBe(20);
    // ...and every one still decrypts back to the same object.
    for (const b of blobs) expect(decryptCredential(b, opts)).toEqual(creds);
  });
});

describe("tamper → auth failure", () => {
  it("a flipped ciphertext byte fails authentication", () => {
    const blob = encryptCredential({ token: "abc" }, opts);
    const packed = Buffer.from(blob.slice(3), "base64");
    // Flip a byte inside the ciphertext (past iv(12)+tag(16)).
    const last = packed.length - 1;
    packed.writeUInt8(packed.readUInt8(last) ^ 0x01, last);
    const tampered = `v1:${packed.toString("base64")}`;
    expect(() => decryptCredential(tampered, opts)).toThrow(CredentialCryptoError);
    try {
      decryptCredential(tampered, opts);
    } catch (err) {
      expect((err as CredentialCryptoError).code).toBe("auth_failed");
    }
  });

  it("a flipped auth-tag byte fails authentication", () => {
    const blob = encryptCredential({ token: "abc" }, opts);
    const packed = Buffer.from(blob.slice(3), "base64");
    packed.writeUInt8(packed.readUInt8(12) ^ 0x80, 12); // first byte of the 16-byte tag
    const tampered = `v1:${packed.toString("base64")}`;
    expect(() => decryptCredential(tampered, opts)).toThrow(/authentication failed/i);
  });

  it("a truncated blob is rejected before decryption", () => {
    expect(() => decryptCredential("v1:AAAA", opts)).toThrow(CredentialCryptoError);
    try {
      decryptCredential("v1:AAAA", opts);
    } catch (err) {
      expect((err as CredentialCryptoError).code).toBe("blob_invalid");
    }
  });

  it("a missing/unknown version prefix is rejected", () => {
    const raw = Buffer.concat([randomBytes(12), randomBytes(16), Buffer.from("x")]).toString("base64");
    expect(() => decryptCredential(raw, opts)).toThrow(/version prefix/i);
    expect(() => decryptCredential(`v2:${raw}`, opts)).toThrow(/version prefix/i);
  });
});

describe("wrong key → failure", () => {
  it("decrypting under a different key fails authentication", () => {
    const blob = encryptCredential({ token: "abc" }, { key: KEY });
    expect(() => decryptCredential(blob, { key: OTHER_KEY })).toThrow(CredentialCryptoError);
    try {
      decryptCredential(blob, { key: OTHER_KEY });
    } catch (err) {
      expect((err as CredentialCryptoError).code).toBe("auth_failed");
    }
  });
});

describe("key validation (fail-closed)", () => {
  it("throws a clear error when the env key is unset", () => {
    expect(() => resolveCredentialKey({ env: {} })).toThrow(/CREDENTIAL_MASTER_KEY is not set/);
    try {
      resolveCredentialKey({ env: {} });
    } catch (err) {
      expect((err as CredentialCryptoError).code).toBe("key_missing");
    }
  });

  it("throws when the key is the wrong length", () => {
    expect(() => resolveCredentialKey({ key: randomBytes(16) })).toThrow(/must be 32 bytes/);
    expect(() => resolveCredentialKey({ env: { CREDENTIAL_MASTER_KEY: "abcd" } })).toThrow(
      CredentialCryptoError,
    );
  });

  it("reads a valid hex key from env", () => {
    const key = resolveCredentialKey({ env: { CREDENTIAL_MASTER_KEY: KEY_HEX } });
    expect(key.equals(KEY)).toBe(true);
  });
});

describe("helpers", () => {
  it("isEncryptedCredential distinguishes blobs from plaintext", () => {
    expect(isEncryptedCredential(encryptCredential({ a: 1 }, opts))).toBe(true);
    expect(isEncryptedCredential("plain-token")).toBe(false);
    expect(isEncryptedCredential({ botToken: "x" })).toBe(false);
    expect(isEncryptedCredential(null)).toBe(false);
  });

  it("credentialBlobsEqual is constant-time equality", () => {
    const a = encryptCredential({ a: 1 }, opts);
    expect(credentialBlobsEqual(a, a)).toBe(true);
    expect(credentialBlobsEqual(a, `${a}x`)).toBe(false);
  });
});
