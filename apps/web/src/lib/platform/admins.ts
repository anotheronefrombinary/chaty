/**
 * Platform-admin membership management (SPEC §15.4 identity).
 *
 * platform_admins is the allowlist that IS the console authorization gate
 * (guard.ts). It is platform-global (no tenant_id, no RLS); chaty_app has CRUD
 * on it via the cluster's default privileges, so these run on getAppDb() with no
 * tenant GUC — the same non-tenant pattern as the tenants root lookup.
 *
 * Chicken-and-egg: there is no UI to grant the FIRST admin (the console is
 * gated by this very table). The founder bootstraps themselves once via the
 * documented SQL in ./README.md; after that, an existing admin can grant/revoke
 * others through the console (POST/DELETE /api/platform/admins → these helpers).
 */
import { drizzleOperators } from "@chaty/core";
import { getAppDb } from "@chaty/db";

export type GrantResult =
  | { status: "granted"; userId: string }
  | { status: "already_admin"; userId: string }
  | { status: "user_not_found" };

async function userIdForEmail(email: string): Promise<string | null> {
  const { sql } = drizzleOperators();
  const res = await getAppDb().execute<{ id: string }>(
    sql`select id from "user" where lower(email) = lower(${email}) limit 1`,
  );
  return res.rows[0]?.id ?? null;
}

/** Grant platform-admin to an existing user id (idempotent). */
export async function grantPlatformAdminByUserId(userId: string): Promise<GrantResult> {
  const { sql } = drizzleOperators();
  const res = await getAppDb().execute<{ user_id: string }>(sql`
    insert into platform_admins (user_id)
    values (${userId})
    on conflict (user_id) do nothing
    returning user_id
  `);
  return res.rows.length > 0
    ? { status: "granted", userId }
    : { status: "already_admin", userId };
}

/** Grant platform-admin by email — resolves the user first, then grants. */
export async function grantPlatformAdminByEmail(email: string): Promise<GrantResult> {
  const userId = await userIdForEmail(email);
  if (!userId) return { status: "user_not_found" };
  return grantPlatformAdminByUserId(userId);
}

/** Revoke platform-admin from a user id. Returns true if a row was removed. */
export async function revokePlatformAdminByUserId(userId: string): Promise<boolean> {
  const { sql } = drizzleOperators();
  const res = await getAppDb().execute(
    sql`delete from platform_admins where user_id = ${userId}`,
  );
  return (res.rowCount ?? 0) > 0;
}

export interface PlatformAdminEntry {
  userId: string;
  email: string | null;
  name: string | null;
  createdAt: string;
}

/** List every platform admin (joined to their user identity), oldest first. */
export async function listPlatformAdmins(): Promise<PlatformAdminEntry[]> {
  const { sql } = drizzleOperators();
  const res = await getAppDb().execute<{
    user_id: string;
    email: string | null;
    name: string | null;
    created_at: string | Date;
  }>(sql`
    select pa.user_id, u.email, u.name, pa.created_at
    from platform_admins pa
    left join "user" u on u.id = pa.user_id
    order by pa.created_at asc
  `);
  return res.rows.map((r) => ({
    userId: r.user_id,
    email: r.email,
    name: r.name,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  }));
}
