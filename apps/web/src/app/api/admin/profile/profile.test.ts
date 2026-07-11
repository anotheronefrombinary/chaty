/**
 * Profile-patch validation tests (SPEC §15.2 Settings; §5.4 mass-assignment).
 * Pure unit — no DB, no session. Proves the strict whitelist is the boundary
 * guard: only `name` is accepted; any smuggled privileged field is rejected
 * loudly rather than silently forwarded to better-auth.
 */
import { describe, expect, it } from "vitest";
import { profilePatchSchema } from "./_lib";

describe("profilePatchSchema", () => {
  it("accepts and trims a name", () => {
    const r = profilePatchSchema.safeParse({ name: "  Alice  " });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.name).toBe("Alice");
  });

  it("rejects an empty or whitespace-only name", () => {
    expect(profilePatchSchema.safeParse({ name: "" }).success).toBe(false);
    expect(profilePatchSchema.safeParse({ name: "   " }).success).toBe(false);
  });

  it("rejects a name over 120 characters", () => {
    expect(profilePatchSchema.safeParse({ name: "x".repeat(121) }).success).toBe(false);
  });

  it("rejects a missing name", () => {
    expect(profilePatchSchema.safeParse({}).success).toBe(false);
  });

  it("rejects smuggled privileged fields (strict whitelist — §5.4)", () => {
    const smuggles: Record<string, unknown>[] = [
      { emailVerified: true },
      { role: "owner" },
      { email: "attacker@example.com" },
      { id: "u_someone_else" },
      { image: "https://evil.example/x.png" },
      { banned: false },
    ];
    for (const extra of smuggles) {
      const r = profilePatchSchema.safeParse({ name: "Alice", ...extra });
      expect(r.success).toBe(false);
    }
  });
});
