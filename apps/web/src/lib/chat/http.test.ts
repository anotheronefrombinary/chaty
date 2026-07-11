/**
 * clientIp() must key the per-IP abuse buckets (§14.1) off a source the client
 * cannot forge. Behind nginx the trusted source is X-Real-IP ($remote_addr,
 * resolved from CF-Connecting-IP and overwritten by the proxy); the leftmost
 * X-Forwarded-For element is attacker-controlled and must never win over it.
 */
import { describe, expect, it } from "vitest";
import { clientIp } from "./http";

describe("clientIp", () => {
  it("prefers the trusted X-Real-IP over a spoofed X-Forwarded-For", () => {
    // Attacker rotates XFF to try to mint a fresh rate-limit bucket; nginx has
    // set X-Real-IP to the true client IP. The trusted value must win.
    const headers = new Headers({
      "x-forwarded-for": "6.6.6.6, 203.0.113.9",
      "x-real-ip": "203.0.113.9",
    });
    expect(clientIp(headers)).toBe("203.0.113.9");
  });

  it("a rotating spoofed XFF cannot change the derived IP when X-Real-IP is fixed", () => {
    const real = "198.51.100.7";
    const a = clientIp(new Headers({ "x-forwarded-for": "1.1.1.1", "x-real-ip": real }));
    const b = clientIp(new Headers({ "x-forwarded-for": "2.2.2.2", "x-real-ip": real }));
    expect(a).toBe(real);
    expect(b).toBe(real);
    expect(a).toBe(b);
  });

  it("falls back to the leftmost XFF only when X-Real-IP is absent (non-proxied/local)", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "192.0.2.5, 10.0.0.1" }))).toBe("192.0.2.5");
  });

  it("trims whitespace on the XFF fallback", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "  192.0.2.5  , 10.0.0.1" }))).toBe("192.0.2.5");
  });

  it("returns 'unknown' when no proxy headers are present", () => {
    expect(clientIp(new Headers())).toBe("unknown");
  });

  it("ignores a blank X-Real-IP and falls through", () => {
    expect(clientIp(new Headers({ "x-real-ip": "   ", "x-forwarded-for": "192.0.2.9" }))).toBe(
      "192.0.2.9",
    );
  });
});
