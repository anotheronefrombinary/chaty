/**
 * Pure unit tests for the widget anon-token codec (SPEC §17.2 / §14.1).
 * No DB, no network. Secrets are driven through process.env; each test starts
 * from a known primary-only secret (beforeEach) and rotation tests override it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ANON_RENEWAL_GRACE_SEC,
  renewAnonToken,
  signAnonToken,
  verifyAnonToken,
} from "./index";

const PRIMARY = "unit-test-secret-PRIMARY-0123456789abcdef";
const ROTATED = "unit-test-secret-ROTATED-fedcba9876543210";

const ORIG_SECRET = process.env.ANON_TOKEN_SECRET;
const ORIG_PREV = process.env.ANON_TOKEN_SECRET_PREV;

function setSecrets(current: string | undefined, prev?: string): void {
  if (current === undefined) delete process.env.ANON_TOKEN_SECRET;
  else process.env.ANON_TOKEN_SECRET = current;
  if (prev === undefined) delete process.env.ANON_TOKEN_SECRET_PREV;
  else process.env.ANON_TOKEN_SECRET_PREV = prev;
}

beforeEach(() => {
  setSecrets(PRIMARY, undefined);
});

afterAll(() => {
  setSecrets(ORIG_SECRET, ORIG_PREV);
});

const TID = randomUUID();
const T = 1_700_000_000; // fixed clock base (unix seconds)

describe("sign → verify roundtrip", () => {
  it("verifies a freshly signed token and returns its anonId", () => {
    const token = signAnonToken(TID, { now: T, ttlSec: 3600 });
    const parts = token.split(".");
    expect(parts).toHaveLength(3);

    const result = verifyAnonToken(TID, token, { now: T + 10 });
    expect(result).not.toBeNull();
    expect(result!.anonId).toBe(parts[0]);
  });

  it("generates an anonId when none is supplied, preserves one when given", () => {
    const auto = signAnonToken(TID, { now: T });
    expect(auto.split(".")[0]).toMatch(/^[A-Za-z0-9_-]+$/);

    const token = signAnonToken(TID, { now: T, anonId: "abc123_-" });
    expect(token.split(".")[0]).toBe("abc123_-");
    expect(verifyAnonToken(TID, token, { now: T })!.anonId).toBe("abc123_-");
  });

  it("rejects a bad tenantId or a dotted anonId at sign time", () => {
    expect(() => signAnonToken("not-a-uuid")).toThrow();
    expect(() => signAnonToken(TID, { anonId: "has.dot" })).toThrow();
  });
});

describe("tamper rejection", () => {
  const token = () => signAnonToken(TID, { now: T, ttlSec: 3600, anonId: "fixedAnon01" });

  it("rejects a flipped signature", () => {
    const [a, e, s] = token().split(".");
    // Mutate the FIRST base64url char, not the last: the signature is 32 bytes,
    // and its final base64url char carries only 4 real bits + 2 padding bits, so
    // flipping it (e.g. "A"→"B") can decode to the SAME digest — a genuinely
    // byte-identical signature that correctly still verifies (flaky ~1/16). The
    // first char maps to the top 6 bits of byte 0, so changing it is always a
    // real change to the signature bytes.
    const flipped = (s![0] === "A" ? "B" : "A") + s!.slice(1);
    expect(verifyAnonToken(TID, `${a}.${e}.${flipped}`, { now: T })).toBeNull();
  });

  it("rejects a swapped anonId (breaks the signed binding)", () => {
    const [, e, s] = token().split(".");
    expect(verifyAnonToken(TID, `attacker99.${e}.${s}`, { now: T })).toBeNull();
  });

  it("rejects a bumped exp (extend-lifetime forgery)", () => {
    const [a, e, s] = token().split(".");
    const bumped = String(Number(e) + 10_000);
    expect(verifyAnonToken(TID, `${a}.${bumped}.${s}`, { now: T })).toBeNull();
  });

  it("rejects a token minted for a different tenant", () => {
    const other = randomUUID();
    expect(verifyAnonToken(other, token(), { now: T })).toBeNull();
  });

  it("rejects structurally malformed tokens", () => {
    expect(verifyAnonToken(TID, "only.two", { now: T })).toBeNull();
    expect(verifyAnonToken(TID, "a.b.c.d", { now: T })).toBeNull();
    expect(verifyAnonToken(TID, "", { now: T })).toBeNull();
    // non-base64url signature chars
    const [a, e] = token().split(".");
    expect(verifyAnonToken(TID, `${a}.${e}.***`, { now: T })).toBeNull();
  });
});

describe("expiry", () => {
  it("accepts before exp, rejects at/after exp", () => {
    const token = signAnonToken(TID, { now: T, ttlSec: 100 });
    expect(verifyAnonToken(TID, token, { now: T + 50 })).not.toBeNull();
    expect(verifyAnonToken(TID, token, { now: T + 100 })).toBeNull(); // >= exp
    expect(verifyAnonToken(TID, token, { now: T + 500 })).toBeNull();
  });
});

describe("renewal preserves anonId within the grace window (§17.2)", () => {
  it("re-mints a still-valid token with the SAME anonId", () => {
    const token = signAnonToken(TID, { now: T, ttlSec: 100, anonId: "keepme_007" });
    const renewed = renewAnonToken(TID, token, { now: T + 50, ttlSec: 100 });
    expect(renewed).not.toBeNull();
    expect(renewed!.anonId).toBe("keepme_007");
    // the new token is independently valid at renewal time
    expect(verifyAnonToken(TID, renewed!.token, { now: T + 50 })!.anonId).toBe(
      "keepme_007",
    );
  });

  it("re-mints an EXPIRED token within grace, preserving identity (no orphaned end_user)", () => {
    const token = signAnonToken(TID, { now: T, ttlSec: 100, anonId: "keepme_007" });
    // expired for plain verify...
    expect(verifyAnonToken(TID, token, { now: T + 150 })).toBeNull();
    // ...but renewable within grace, same anonId
    const renewed = renewAnonToken(TID, token, {
      now: T + 150,
      graceSec: 1000,
      ttlSec: 100,
    });
    expect(renewed!.anonId).toBe("keepme_007");
    expect(renewed!.exp).toBe(T + 150 + 100);
  });

  it("refuses renewal past the grace window", () => {
    const token = signAnonToken(TID, { now: T, ttlSec: 100, anonId: "keepme_007" });
    const renewed = renewAnonToken(TID, token, {
      now: T + 100 + 2000,
      graceSec: 1000,
    });
    expect(renewed).toBeNull();
  });

  it("refuses to renew a tampered token", () => {
    const [a, e, s] = signAnonToken(TID, { now: T }).split(".");
    expect(renewAnonToken(TID, `attacker.${e}.${s}`, { now: T })).toBeNull();
  });

  it("exposes a sane default grace window", () => {
    expect(DEFAULT_ANON_RENEWAL_GRACE_SEC).toBeGreaterThan(0);
  });
});

describe("secret rotation — two-key overlap (§17.2)", () => {
  it("verifies a token signed under the PREVIOUS secret after rotation", () => {
    setSecrets(PRIMARY, undefined);
    const token = signAnonToken(TID, { now: T, ttlSec: 3600 });

    // rotate: PRIMARY becomes prev, ROTATED becomes current
    setSecrets(ROTATED, PRIMARY);
    expect(verifyAnonToken(TID, token, { now: T + 10 })).not.toBeNull();
  });

  it("renewal migrates an old-secret token forward to the current secret", () => {
    setSecrets(PRIMARY, undefined);
    const token = signAnonToken(TID, { now: T, ttlSec: 3600, anonId: "rotateMe1" });

    setSecrets(ROTATED, PRIMARY);
    const renewed = renewAnonToken(TID, token, { now: T + 10, ttlSec: 3600 });
    expect(renewed!.anonId).toBe("rotateMe1");

    // drop the previous secret entirely: the OLD token no longer verifies,
    // but the RENEWED token (signed under current) still does.
    setSecrets(ROTATED, undefined);
    expect(verifyAnonToken(TID, token, { now: T + 20 })).toBeNull();
    expect(verifyAnonToken(TID, renewed!.token, { now: T + 20 })!.anonId).toBe(
      "rotateMe1",
    );
  });
});

describe("fail-closed on misconfiguration", () => {
  it("throws when ANON_TOKEN_SECRET is absent", () => {
    setSecrets(undefined, undefined);
    expect(() => signAnonToken(TID, { now: T })).toThrow(/ANON_TOKEN_SECRET/);
  });
});
