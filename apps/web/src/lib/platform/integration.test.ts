/**
 * Platform-console integration tests (SPEC §14.7 / §15.4). These drive the
 * DB-touching read paths that the pure/unit tests don't: the cross-tenant
 * metrics aggregate (ops pool), the dead-letter existence guard (admin pool),
 * the impersonation audit read, and admin-by-email management — all against the
 * live `chaty` DB with a throwaway tenant carrying real usage. Cleans up after.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  conversations,
  creditLedger,
  getAppDb,
  messages,
  tenantDaily,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import { listDeadLetters } from "./dead-letters";
import { getTenantMetrics, listTenantMetrics, USD_PER_CREDIT } from "./metrics";
import { listImpersonationAudit, startImpersonation } from "./impersonation";
import {
  grantPlatformAdminByEmail,
  listPlatformAdmins,
  revokePlatformAdminByUserId,
} from "./admins";

const createdTenantIds: string[] = [];
const createdUserIds: string[] = [];

const REPLY_COST = "0.001234";
const PURCHASED = 500;

async function seedTenantWithUsage(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Metrics Test ${suffix}`,
      slug: `metrics-test-${suffix}`,
      publicKey: `pk_test_metrics_${suffix}`,
      plan: "pro",
    })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);

  await withTenant(tenantId, async (tx) => {
    const [conv] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "widget", status: "ai" })
      .returning({ id: conversations.id });
    await tx.insert(messages).values({
      tenantId,
      conversationId: conv!.id,
      role: "assistant",
      content: "Sure!",
      costUsd: REPLY_COST,
      inputTokens: 10,
      outputTokens: 5,
      isPlayground: false,
    });
    await tx.insert(creditLedger).values({
      tenantId,
      delta: PURCHASED,
      reason: "purchase",
      ref: `test_${suffix}`,
    });
  });
  return tenantId;
}

/**
 * Seed a tenant whose reconciled daily rollup (tenant_daily, leg-2 true LiteLLM
 * spend) DISAGREES with the raw messages.cost_usd estimate for the same day, so a
 * reader that prefers tenant_daily reports the reconciled figure. Yesterday (UTC)
 * so a full settled day exists.
 */
const RECONCILED_COST = "2.000000";
const MESSAGES_ESTIMATE = "0.500000";

async function seedTenantWithReconciledDaily(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Reconciled Test ${suffix}`,
      slug: `reconciled-test-${suffix}`,
      publicKey: `pk_test_recon_${suffix}`,
      plan: "pro",
    })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);

  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10); // yesterday, UTC
  await withTenant(tenantId, async (tx) => {
    const [conv] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "widget", status: "ai" })
      .returning({ id: conversations.id });
    // the granular estimate the reply path writes (under-counts true spend)
    await tx.insert(messages).values({
      tenantId,
      conversationId: conv!.id,
      role: "assistant",
      content: "Sure!",
      costUsd: MESSAGES_ESTIMATE,
      isPlayground: false,
      createdAt: new Date(`${day}T12:00:00Z`),
    });
    // the reconciled true spend leg-2 wrote for that SAME day
    await tx.insert(tenantDaily).values({ tenantId, day, replies: 1, costUsd: RECONCILED_COST });
    await tx.insert(creditLedger).values({
      tenantId,
      delta: PURCHASED,
      reason: "purchase",
      ref: `recon_${suffix}`,
    });
  });
  return tenantId;
}

async function createUser(): Promise<{ id: string; email: string }> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  const email = `${suffix}@example.test`;
  await getAppDb().insert(userTable).values({ id, name: `T ${suffix}`, email });
  createdUserIds.push(id);
  return { id, email };
}

afterAll(async () => {
  const { sql } = drizzleOperators();
  const db = getAppDb();
  for (const id of createdTenantIds) await db.execute(sql`delete from tenants where id = ${id}`);
  for (const id of createdUserIds) await db.execute(sql`delete from "user" where id = ${id}`);
  await import("@chaty/db").then((m) => m.closePools());
});

describe("listTenantMetrics / getTenantMetrics (ops pool + margin math)", () => {
  let tenantId: string;
  beforeAll(async () => {
    tenantId = await seedTenantWithUsage();
  });

  it("aggregates usage + margin for the seeded tenant (cross-tenant read)", async () => {
    const all = await listTenantMetrics();
    const t = all.find((m) => m.id === tenantId);
    expect(t).toBeDefined();
    expect(t!.plan).toBe("pro"); // reads the real tenants.plan column (§11.5)
    expect(t!.replies30d).toBe(1);
    expect(t!.creditsPurchased).toBe(PURCHASED);
    expect(t!.costUsd).toBeCloseTo(Number(REPLY_COST), 6);
    expect(t!.revenueUsd).toBeCloseTo(PURCHASED * USD_PER_CREDIT, 6);
    expect(t!.marginUsd).toBeCloseTo(PURCHASED * USD_PER_CREDIT - Number(REPLY_COST), 6);
  });

  it("single-tenant detail matches (withTenant path)", async () => {
    const t = await getTenantMetrics(tenantId);
    expect(t).not.toBeNull();
    expect(t!.replies30d).toBe(1);
    expect(t!.creditsPurchased).toBe(PURCHASED);
    expect(await getTenantMetrics("99999999-9999-4999-8999-999999999999")).toBeNull();
  });

  it("§14.7 margin cost PREFERS reconciled tenant_daily over the raw messages sum", async () => {
    const tid = await seedTenantWithReconciledDaily();

    // Cross-tenant list (ops pool).
    const all = await listTenantMetrics();
    const t = all.find((m) => m.id === tid);
    expect(t).toBeDefined();
    // reconciled $2.00, NOT the $0.50 messages estimate (nor their $2.50 sum).
    expect(t!.costUsd).toBeCloseTo(Number(RECONCILED_COST), 6);
    expect(t!.costUsd30d).toBeCloseTo(Number(RECONCILED_COST), 6);
    // margin is non-zero and computed off the reconciled cost.
    expect(t!.marginUsd).toBeCloseTo(PURCHASED * USD_PER_CREDIT - Number(RECONCILED_COST), 6);

    // Single-tenant detail (withTenant) agrees.
    const detail = await getTenantMetrics(tid);
    expect(detail!.costUsd).toBeCloseTo(Number(RECONCILED_COST), 6);
  });
});

describe("listDeadLetters (admin pool, resilient)", () => {
  it("does not throw and reports worker-init state", async () => {
    const res = await listDeadLetters();
    expect(Array.isArray(res.jobs)).toBe(true);
    expect(typeof res.workerInitialized).toBe("boolean");
  });
});

describe("impersonation audit + admins-by-email", () => {
  it("records an impersonation in the global audit read", async () => {
    const tenantId = await seedTenantWithUsage();
    const started = await startImpersonation("u_audit_admin", tenantId, "integration check");
    expect(started).not.toBeNull();
    const audit = await listImpersonationAudit(200);
    const entry = audit.find((e) => e.id === started!.impersonationId);
    expect(entry).toBeDefined();
    expect(entry!.tenantId).toBe(tenantId);
    expect(entry!.reason).toBe("integration check");
    expect(entry!.endedAt).toBeNull();
  });

  it("grants + lists + revokes a platform admin by email", async () => {
    const u = await createUser();
    const granted = await grantPlatformAdminByEmail(u.email);
    expect(granted.status).toBe("granted");

    const admins = await listPlatformAdmins();
    expect(admins.some((a) => a.userId === u.id && a.email === u.email)).toBe(true);

    // Idempotent second grant.
    expect((await grantPlatformAdminByEmail(u.email)).status).toBe("already_admin");
    // Unknown email.
    expect((await grantPlatformAdminByEmail("nobody-xyz@example.test")).status).toBe(
      "user_not_found",
    );

    expect(await revokePlatformAdminByUserId(u.id)).toBe(true);
  });
});
