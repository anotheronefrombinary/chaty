/**
 * Audited impersonation (SPEC §14.5 + §15.4).
 *
 * The founder can open an AUDITED, tenant-scoped session to inspect one
 * tenant's private surface from the console. Non-negotiable properties (the
 * brief): "impersonation must be scoped and logged, NEVER a silent
 * god-session."
 *
 *   - LOGGED: startImpersonation writes an admin_impersonations row (which
 *     admin, which tenant, when, why). stopImpersonation stamps ended_at. The
 *     row is the tamper record; the console renders a persistent banner while
 *     one is open.
 *   - SCOPED: a signed, httpOnly cookie binds the live session to exactly one
 *     tenant id + the acting admin's user id + the audit row id. The cookie is
 *     only *evidence*; getActiveImpersonation re-reads the audit row under
 *     withTenant(thatTenant) and treats it as live ONLY while ended_at IS NULL —
 *     so a stopped (or forged, or replayed-after-stop) cookie grants nothing.
 *   - NOT SILENT: the deep tenant views refuse to render PII unless an active
 *     impersonation bound to that exact tenant exists, and the banner is always
 *     visible while it does.
 *
 * admin_impersonations is a tenant-owned table (tenant_id + FORCE RLS). The
 * console always knows the target tenant at write time, so every read and write
 * here runs inside withTenant(tenantId) — the GUC is naturally present, the RLS
 * WITH CHECK passes, and the row can only ever point at the tenant being
 * impersonated (schema.ts documents this decision).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { drizzleOperators } from "@chaty/core";
import { dangerouslyCrossTenantDb, withTenant } from "@chaty/db";

/** Name of the signed impersonation cookie (httpOnly; the console reads it server-side). */
export const IMPERSONATION_COOKIE = "chaty_impersonation";

/** What the signed cookie carries. Integrity-protected; never trusted without a DB re-check. */
export interface ImpersonationClaims {
  /** admin_impersonations.id — the audit row this session is bound to. */
  impersonationId: string;
  /** The single tenant this session may inspect. */
  tenantId: string;
  /** The platform-admin user id that opened it (must equal the live session user). */
  adminUserId: string;
  /** ISO start timestamp (display only; authority is the DB row). */
  startedAt: string;
}

/** A verified, currently-open impersonation resolved from cookie + DB. */
export interface ActiveImpersonation extends ImpersonationClaims {
  tenantName: string;
}

function secret(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (!s) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set — required to sign the impersonation cookie.",
    );
  }
  return s;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function sign(payloadB64: string): string {
  return b64url(createHmac("sha256", secret()).update(payloadB64).digest());
}

/**
 * Serialize + HMAC-sign the claims into `payload.signature`. A tenant cannot
 * forge this (no secret), and any tampering flips the signature.
 */
export function encodeImpersonationCookie(claims: ImpersonationClaims): string {
  const payloadB64 = b64url(Buffer.from(JSON.stringify(claims), "utf8"));
  return `${payloadB64}.${sign(payloadB64)}`;
}

/**
 * Verify the signature (constant-time) and parse the claims, or null for any
 * missing/malformed/forged token. Pure — no DB, no session; the DB liveness
 * check is getActiveImpersonation's job.
 */
export function decodeImpersonationCookie(
  raw: string | null | undefined,
): ImpersonationClaims | null {
  if (!raw || typeof raw !== "string") return null;
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot === raw.length - 1) return null;
  const payloadB64 = raw.slice(0, dot);
  const providedSig = raw.slice(dot + 1);
  const expectedSig = sign(payloadB64);
  // Length guard before timingSafeEqual (it throws on unequal lengths).
  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const json = Buffer.from(payloadB64, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as Partial<ImpersonationClaims>;
    if (
      typeof parsed.impersonationId === "string" &&
      typeof parsed.tenantId === "string" &&
      typeof parsed.adminUserId === "string" &&
      typeof parsed.startedAt === "string"
    ) {
      return {
        impersonationId: parsed.impersonationId,
        tenantId: parsed.tenantId,
        adminUserId: parsed.adminUserId,
        startedAt: parsed.startedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export interface StartedImpersonation {
  impersonationId: string;
  tenantId: string;
  startedAt: string;
}

/**
 * Open an audited impersonation: insert the admin_impersonations row under
 * withTenant(tenantId) (RLS WITH CHECK passes — GUC = the target tenant) and
 * return the ids the caller signs into the cookie. Reason is optional free text.
 * Returns null if the tenant does not exist (RLS/FK makes a bogus id write a
 * no-op we surface as "not found").
 */
export async function startImpersonation(
  adminUserId: string,
  tenantId: string,
  reason: string | null,
): Promise<StartedImpersonation | null> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    // Guard: the tenant must exist and be visible under this GUC. Without this,
    // the FK on tenant_id would raise a raw 23503 instead of a clean 404.
    const t = await tx.execute<{ id: string }>(
      sql`select id from tenants where id = ${tenantId}`,
    );
    if (t.rows.length === 0) return null;

    const res = await tx.execute<{ id: string; started_at: string | Date }>(sql`
      insert into admin_impersonations (tenant_id, platform_admin_user_id, reason)
      values (${tenantId}, ${adminUserId}, ${reason ?? null})
      returning id, started_at
    `);
    const row = res.rows[0];
    if (!row) return null;
    const startedAt =
      row.started_at instanceof Date
        ? row.started_at.toISOString()
        : new Date(row.started_at).toISOString();
    return { impersonationId: row.id, tenantId, startedAt };
  });
}

/**
 * Close an impersonation: stamp ended_at on the (still-open) audit row for this
 * admin. Idempotent — a second stop, or a stop of an already-closed/foreign row,
 * updates zero rows and returns false. Scoped by tenant GUC + the acting admin.
 */
export async function stopImpersonation(
  adminUserId: string,
  impersonationId: string,
  tenantId: string,
): Promise<boolean> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute(sql`
      update admin_impersonations
         set ended_at = now()
       where id = ${impersonationId}
         and tenant_id = ${tenantId}
         and platform_admin_user_id = ${adminUserId}
         and ended_at is null
    `);
    return (res.rowCount ?? 0) > 0;
  });
}

/**
 * Resolve the cookie to a LIVE impersonation, or null. This is the authority
 * (the cookie alone is never trusted):
 *   1. verify the signature + shape (decodeImpersonationCookie);
 *   2. the acting admin in the cookie MUST equal the current session user
 *      (a stolen/borrowed cookie can't drive another admin's session);
 *   3. under withTenant(tenantId), the audit row must exist AND have
 *      ended_at IS NULL — a stopped session (or a cookie replayed after stop)
 *      resolves to null.
 * On success, also returns the tenant name for the banner.
 */
export async function getActiveImpersonation(
  sessionUserId: string,
  cookieValue: string | null | undefined,
): Promise<ActiveImpersonation | null> {
  const claims = decodeImpersonationCookie(cookieValue);
  if (!claims) return null;
  if (claims.adminUserId !== sessionUserId) return null;

  const { sql } = drizzleOperators();
  return withTenant(claims.tenantId, async (tx) => {
    const res = await tx.execute<{ tenant_name: string }>(sql`
      select t.name as tenant_name
        from admin_impersonations ai
        join tenants t on t.id = ai.tenant_id
       where ai.id = ${claims.impersonationId}
         and ai.tenant_id = ${claims.tenantId}
         and ai.platform_admin_user_id = ${claims.adminUserId}
         and ai.ended_at is null
    `);
    const row = res.rows[0];
    if (!row) return null;
    return { ...claims, tenantName: row.tenant_name };
  });
}

export interface ImpersonationAuditEntry {
  id: string;
  tenantId: string;
  tenantName: string | null;
  adminUserId: string;
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
}

/**
 * The console's impersonation audit view: every admin × every tenant, most
 * recent first. This is the ONE sanctioned cross-tenant read of
 * admin_impersonations — "why read every tenant's rows?" → "it IS the audit
 * log" (schema.ts) — so it goes through dangerouslyCrossTenantDb(). Caller must
 * have passed requirePlatformAdmin.
 */
export async function listImpersonationAudit(
  limit = 50,
): Promise<ImpersonationAuditEntry[]> {
  const { sql } = drizzleOperators();
  const capped = Math.min(Math.max(1, Math.trunc(limit)), 200);
  const res = await dangerouslyCrossTenantDb().execute<{
    id: string;
    tenant_id: string;
    tenant_name: string | null;
    platform_admin_user_id: string;
    reason: string | null;
    started_at: string | Date;
    ended_at: string | Date | null;
  }>(sql`
    select
      ai.id, ai.tenant_id, t.name as tenant_name,
      ai.platform_admin_user_id, ai.reason, ai.started_at, ai.ended_at
    from admin_impersonations ai
    left join tenants t on t.id = ai.tenant_id
    order by ai.started_at desc
    limit ${capped}
  `);
  return res.rows.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    tenantName: r.tenant_name,
    adminUserId: r.platform_admin_user_id,
    reason: r.reason,
    startedAt: r.started_at instanceof Date ? r.started_at.toISOString() : String(r.started_at),
    endedAt:
      r.ended_at == null
        ? null
        : r.ended_at instanceof Date
          ? r.ended_at.toISOString()
          : String(r.ended_at),
  }));
}
