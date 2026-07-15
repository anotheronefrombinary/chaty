/**
 * Pure unit tests (no DB) for the orders money math + the confirmation-token
 * codec. The DB-backed two-phase flow lives in orders.test.ts.
 */
import { describe, expect, it } from "vitest";
import { centsToMoney, lineTotalCents, moneyToCents, sumCents } from "./money";
import {
  computePayloadHash,
  mintConfirmationToken,
  verifyConfirmationToken,
  type ConfirmTokenPayload,
} from "./token";
import type { ResolvedLine } from "./resolve";

describe("money helpers (integer cents — no float drift)", () => {
  it("parses numeric(12,2) strings to cents", () => {
    expect(moneyToCents("12.00")).toBe(1200);
    expect(moneyToCents("12")).toBe(1200);
    expect(moneyToCents("12.5")).toBe(1250);
    expect(moneyToCents("0.99")).toBe(99);
  });

  it("rejects garbage / signed / over-precision", () => {
    expect(moneyToCents("abc")).toBeNull();
    expect(moneyToCents("-1.00")).toBeNull();
    expect(moneyToCents("1.234")).toBeNull();
    expect(moneyToCents("")).toBeNull();
  });

  it("formats cents back to money", () => {
    expect(centsToMoney(1200)).toBe("12.00");
    expect(centsToMoney(99)).toBe("0.99");
    expect(centsToMoney(0)).toBe("0.00");
  });

  it("recomputes line totals and sums without float error", () => {
    // 0.1 + 0.2 float trap: three lines of 0.10 must be exactly 0.30.
    expect(lineTotalCents("0.10", 3)).toBe(30);
    expect(lineTotalCents("12.50", 3)).toBe(3750);
    expect(lineTotalCents("12.00", 0)).toBeNull(); // qty must be positive
    expect(sumCents([1200, 3750, 30])).toBe(4980);
  });
});

function line(overrides: Partial<ResolvedLine> = {}): ResolvedLine {
  return {
    productId: "11111111-1111-1111-1111-111111111111",
    variantId: "22222222-2222-2222-2222-222222222222",
    name: "Test Tee",
    options: { size: "m" },
    qty: 2,
    unitPrice: "12.00",
    currency: "USD",
    backorder: false,
    ...overrides,
  };
}

function payload(overrides: Partial<ConfirmTokenPayload> = {}): ConfirmTokenPayload {
  return {
    v: 1,
    tokenId: "33333333-3333-3333-3333-333333333333",
    tenantId: "44444444-4444-4444-4444-444444444444",
    conversationId: "55555555-5555-5555-5555-555555555555",
    lines: [line()],
    total: "24.00",
    currency: "USD",
    contact: { name: "Jane" },
    couponCode: null,
    adjustments: [],
    exp: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  };
}

describe("confirmation token codec (HMAC — tamper/replay proof)", () => {
  it("round-trips a payload through mint → verify", () => {
    const p = payload();
    const token = mintConfirmationToken(p);
    const v = verifyConfirmationToken(token);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.payload.tokenId).toBe(p.tokenId);
      expect(v.payload.total).toBe("24.00");
      expect(v.payload.lines[0]!.unitPrice).toBe("12.00");
    }
  });

  it("rejects a tampered payload segment", () => {
    const token = mintConfirmationToken(payload());
    const [b64, sig] = token.split(".");
    // flip a byte in the payload → HMAC no longer matches
    const flipped = (b64![5] === "A" ? "B" : "A") + b64!.slice(1);
    expect(verifyConfirmationToken(`${flipped}.${sig}`).ok).toBe(false);
  });

  it("rejects a tampered signature and malformed tokens", () => {
    const token = mintConfirmationToken(payload());
    const [b64] = token.split(".");
    expect(verifyConfirmationToken(`${b64}.deadbeef`).ok).toBe(false);
    expect(verifyConfirmationToken("not-a-token").ok).toBe(false);
    expect(verifyConfirmationToken("").ok).toBe(false);
    expect(verifyConfirmationToken(`${b64}.`).ok).toBe(false);
  });

  it("cannot forge a token for a different price (MAC covers the payload)", () => {
    // An attacker who edits the price but keeps the old signature is rejected.
    const p = payload({ total: "24.00" });
    const token = mintConfirmationToken(p);
    const [, sig] = token.split(".");
    const forged = { ...p, total: "0.01", lines: [line({ unitPrice: "0.01" })] };
    const forgedB64 = Buffer.from(JSON.stringify(forged), "utf8").toString("base64url");
    expect(verifyConfirmationToken(`${forgedB64}.${sig}`).ok).toBe(false);
  });
});

describe("computePayloadHash (money-critical digest)", () => {
  it("is stable and independent of line order", () => {
    const a = line({ variantId: "aaaaaaaa-0000-0000-0000-000000000000", unitPrice: "10.00", qty: 1 });
    const b = line({ variantId: "bbbbbbbb-0000-0000-0000-000000000000", unitPrice: "12.00", qty: 2 });
    const exp = 1_800_000_000;
    const h1 = computePayloadHash([a, b], "34.00", "USD", exp, null);
    const h2 = computePayloadHash([b, a], "34.00", "USD", exp, null);
    expect(h1).toBe(h2);
  });

  it("changes when a price, total, currency, expiry, or coupon moves", () => {
    const base = [line({ unitPrice: "12.00", qty: 2 })];
    const exp = 1_800_000_000;
    const h = computePayloadHash(base, "24.00", "USD", exp, null);
    expect(computePayloadHash([line({ unitPrice: "13.00", qty: 2 })], "24.00", "USD", exp, null)).not.toBe(h);
    expect(computePayloadHash(base, "25.00", "USD", exp, null)).not.toBe(h);
    expect(computePayloadHash(base, "24.00", "EUR", exp, null)).not.toBe(h);
    expect(computePayloadHash(base, "24.00", "USD", exp + 1, null)).not.toBe(h);
    // The applied coupon is MAC-covered (§2 canonical JSON): swapping it changes the hash.
    expect(computePayloadHash(base, "24.00", "USD", exp, "TEN")).not.toBe(
      computePayloadHash(base, "24.00", "USD", exp, null),
    );
  });
});
