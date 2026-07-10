/**
 * Platform auth-gate tests (SPEC §15.4 — SECURITY-CRITICAL).
 *
 * Proves the god-mode gate against a live DB: a seeded platform admin is
 * allowed; a normal tenant user (and an unknown / absent id) is denied with the
 * 404-shaped PlatformForbiddenError — the console must not leak its existence to
 * a non-admin. Also pins the error→response mapping the /api/platform/* routes
 * rely on (non-admin → HTTP 404, not 401/403).
 *
 * Provisions its own throwaway user + tenant in the `chaty` DB and cleans up
 * (FK cascades handle platform_admins / tenant_members); seed data is untouched.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getAppDb,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import {
  PlatformForbiddenError,
  platformResponse,
  resolvePlatformAdmin,
} from "./guard";
import { grantPlatformAdminByUserId, revokePlatformAdminByUserId } from "./admins";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb()
    .insert(userTable)
    .values({ id, name: `Test ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenantMembership(userId: string): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Guard Test ${suffix}`,
      slug: `guard-test-${suffix}`,
      publicKey: `pk_test_guard_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  // tenant_members is RLS-forced: the INSERT must carry the tenant GUC.
  await withTenant(tenantId, (tx) =>
    tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }),
  );
  return tenantId;
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) {
    await db.execute(sql`delete from tenants where id = ${id}`);
  }
  for (const id of createdUserIds) {
    await db.execute(sql`delete from "user" where id = ${id}`);
  }
  await import("@chaty/db").then((m) => m.closePools());
});

describe("resolvePlatformAdmin", () => {
  let normalUserId: string;
  let adminUserId: string;

  beforeAll(async () => {
    normalUserId = await createUser();
    await createTenantMembership(normalUserId); // a real, ordinary tenant owner
    adminUserId = await createUser();
    await grantPlatformAdminByUserId(adminUserId);
  });

  it("denies a normal tenant user (PlatformForbiddenError → 404)", async () => {
    await expect(resolvePlatformAdmin(normalUserId)).rejects.toBeInstanceOf(
      PlatformForbiddenError,
    );
  });

  it("allows a seeded platform admin", async () => {
    await expect(resolvePlatformAdmin(adminUserId)).resolves.toBe(adminUserId);
  });

  it("denies an absent / null session user id", async () => {
    await expect(resolvePlatformAdmin(null)).rejects.toBeInstanceOf(
      PlatformForbiddenError,
    );
    await expect(resolvePlatformAdmin(undefined)).rejects.toBeInstanceOf(
      PlatformForbiddenError,
    );
  });

  it("denies an unknown user id", async () => {
    await expect(
      resolvePlatformAdmin("u_does_not_exist_zzz"),
    ).rejects.toBeInstanceOf(PlatformForbiddenError);
  });

  it("denies again immediately after revoke", async () => {
    const u = await createUser();
    await grantPlatformAdminByUserId(u);
    await expect(resolvePlatformAdmin(u)).resolves.toBe(u);
    const removed = await revokePlatformAdminByUserId(u);
    expect(removed).toBe(true);
    await expect(resolvePlatformAdmin(u)).rejects.toBeInstanceOf(
      PlatformForbiddenError,
    );
  });
});

describe("platformResponse (the /api/platform 404 posture)", () => {
  it("maps PlatformForbiddenError to HTTP 404, not 401/403", async () => {
    const res = platformResponse(new PlatformForbiddenError());
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  it("maps any other error to an opaque 500", async () => {
    const res = platformResponse(new Error("boom"));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("internal_error");
  });
});
