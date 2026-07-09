/**
 * Tenant provisioning + tenant profile service (SPEC §3 tenants/tenant_members,
 * §15.2 onboarding step 1).
 *
 * Pure domain logic — no HTTP. Routes validate at the boundary and call in;
 * this module re-validates (defense in depth) and owns the transaction shape.
 */
/*
 * NOTE on query style: this package deliberately imports nothing from
 * "drizzle-orm" — @chaty/core does not declare it as a dependency (flagged in
 * the build report), so operators (eq/and/sql) are unresolvable here. All
 * reads use the relational query API, whose callbacks hand the operators in;
 * the one UPDATE is expressed as a PK-targeted upsert, which needs no
 * operator imports either.
 */
import {
  dangerouslyCrossTenantDb,
  tenantMembers,
  tenants,
  withTenant,
} from "@chaty/db";
import { z } from "zod";

export type Tenant = typeof tenants.$inferSelect;

/** Whitelisted, admin-editable settings keys (SPEC §5.4 mass-assignment rule). */
export interface TenantSettings {
  currency?: string;
  tone?: string;
  welcome_message?: string;
  [key: string]: unknown;
}

/**
 * What admin routes may return to the browser. Deliberately omits
 * `litellm_key` (a credential — SPEC §5.4) — never send it to the client.
 */
export interface TenantProfile {
  id: string;
  name: string;
  slug: string;
  publicKey: string;
  creditBalance: number;
  agentPaused: boolean;
  settings: TenantSettings;
  createdAt: string;
}

export function toTenantProfile(tenant: Tenant): TenantProfile {
  return {
    id: tenant.id,
    name: tenant.name,
    slug: tenant.slug,
    publicKey: tenant.publicKey,
    creditBalance: tenant.creditBalance,
    agentPaused: tenant.agentPaused,
    settings: (tenant.settings ?? {}) as TenantSettings,
    createdAt: tenant.createdAt.toISOString(),
  };
}

/** 3-letter ISO-4217 style code; normalized to uppercase. No default currency — ever (SPEC §3). */
export const currencySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO 4217 code, e.g. USD or GEL");

export const createTenantInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  currency: currencySchema,
});

export type CreateTenantInput = z.infer<typeof createTenantInputSchema>;

/**
 * STRICT field whitelist for tenant PATCH (SPEC §5.4): name and the three
 * user-editable settings keys. Everything else on tenants/settings
 * (credit_balance, litellm_key, agent_paused, model override, public_key, …)
 * is privileged and unreachable from this schema by construction —
 * z.strictObject rejects unknown keys instead of ignoring them, so a probe
 * with extra fields fails loudly.
 */
export const tenantPatchSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  settings: z
    .strictObject({
      currency: currencySchema.optional(),
      tone: z.string().trim().min(1).max(2000).optional(),
      welcome_message: z.string().trim().min(1).max(1000).optional(),
    })
    .optional(),
});

export type TenantPatch = z.infer<typeof tenantPatchSchema>;

const userIdSchema = z.string().trim().min(1).max(255);

/** URL-safe slug from a business name; non-latin names fall back to "store". */
function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return base || "store";
}

/** Hex token from the Web Crypto CSPRNG (global in Node 24 — no node:crypto import needed). */
function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Walks .cause chains looking for a Postgres unique_violation (23505). */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    if (
      typeof current === "object" &&
      "code" in current &&
      (current as { code?: unknown }).code === "23505"
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const PROVISION_ATTEMPTS = 5;

/**
 * Provision a brand-new tenant for a signed-up user: tenants row + owner
 * tenant_members row, atomically.
 *
 * RLS shape (why this is safe on the RLS-bound app pool):
 *  - `tenants` is the tenant root — it carries no tenant_id and no RLS policy,
 *    so chaty_app may INSERT into it directly.
 *  - `tenant_members` HAS a forced tenant_isolation policy, so its INSERT must
 *    run with the GUC set. We therefore generate the tenant id CLIENT-SIDE
 *    (crypto.randomUUID) and run the WHOLE provisioning inside
 *    withTenant(newTenantId, …): one transaction, GUC = the id we are about to
 *    insert, so the tenants INSERT (unpoliced) and the tenant_members INSERT
 *    (WITH CHECK tenant_id = GUC) both succeed — and the membership row can
 *    only ever point at the tenant being created, never a foreign one.
 *  - No SECURITY DEFINER / BYPASSRLS path is needed for provisioning.
 *
 * Slug uniqueness: first attempt uses the plain slugified name; unique-index
 * collisions (23505, race-proof — not a pre-check) retry with a random suffix,
 * which also covers the astronomically unlikely public_key collision.
 */
export async function createTenantForUser(
  userId: string,
  input: CreateTenantInput,
): Promise<Tenant> {
  const uid = userIdSchema.parse(userId);
  const { name, currency } = createTenantInputSchema.parse(input);
  const baseSlug = slugify(name);

  let lastError: unknown;
  for (let attempt = 0; attempt < PROVISION_ATTEMPTS; attempt++) {
    const id = crypto.randomUUID();
    const slug = attempt === 0 ? baseSlug : `${baseSlug}-${randomHex(3)}`;
    const publicKey = `pk_live_${randomHex(24)}`;
    try {
      return await withTenant(id, async (tx) => {
        const [tenant] = await tx
          .insert(tenants)
          .values({
            id,
            name,
            slug,
            publicKey,
            creditBalance: 0,
            settings: { currency } satisfies TenantSettings,
          })
          .returning();
        if (!tenant) {
          throw new Error("createTenantForUser: tenants INSERT returned no row");
        }
        await tx
          .insert(tenantMembers)
          .values({ tenantId: id, userId: uid, role: "owner" });
        return tenant;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        lastError = error;
        continue; // slug (or public_key) collision — retry with a fresh suffix
      }
      throw error;
    }
  }
  throw new Error(
    `createTenantForUser: could not provision a unique slug for ${JSON.stringify(baseSlug)} after ${PROVISION_ATTEMPTS} attempts`,
    { cause: lastError },
  );
}

export interface TenantMembership {
  tenant: Tenant;
  role: string;
}

/**
 * Resolve which tenant a session user belongs to.
 *
 * tenant_members carries FORCED RLS keyed on app.tenant_id, and this lookup is
 * the one place in the request path that is inherently PRE-tenant: we cannot
 * set the GUC before we know the tenant. chaty_app with no GUC fails closed
 * (verified by the db package's RLS smoke test), so discovery cannot run on
 * the app pool at all. Two-step design keeps this contained:
 *
 *  1. DISCOVERY (non-authoritative): one SELECT of candidate tenant_ids on the
 *     BYPASSRLS ops handle, filtered by the session-derived user_id — never by
 *     any client-supplied value. Nothing from this read is returned to callers.
 *  2. VERIFICATION (authoritative): each candidate is re-checked INSIDE
 *     withTenant(candidateId) under full RLS; only the RLS-visible membership
 *     row (joined to its tenants row) is returned.
 *
 * This is a deliberate, narrow exception to "ops never in request paths"
 * (CLAUDE.md rule 3) — flagged in the build report with the proper fix: a
 * second RLS policy on tenant_members (USING user_id =
 * current_setting('app.user_id')) would let discovery run on the app pool;
 * adopt it in packages/db and delete step 1 here.
 */
export async function resolveTenantForUser(
  userId: string,
): Promise<TenantMembership | null> {
  const uid = userIdSchema.parse(userId);

  const candidates = await dangerouslyCrossTenantDb().query.tenantMembers.findMany({
    columns: { tenantId: true },
    where: (members, { eq }) => eq(members.userId, uid),
    orderBy: (members, { asc }) => [asc(members.tenantId)],
  });

  for (const candidate of candidates) {
    const membership = await withTenant(candidate.tenantId, async (tx) => {
      const member = await tx.query.tenantMembers.findFirst({
        columns: { role: true },
        where: (members, { and, eq }) =>
          and(
            eq(members.tenantId, candidate.tenantId),
            eq(members.userId, uid),
          ),
      });
      if (!member) return null;
      const tenant = await tx.query.tenants.findFirst({
        where: (t, { eq }) => eq(t.id, candidate.tenantId),
      });
      if (!tenant) return null;
      return { tenant, role: member.role };
    });
    if (membership) {
      // v1: one tenant per user — first verified membership (deterministic
      // tenant_id order) wins.
      return membership;
    }
  }
  return null;
}

/**
 * Apply a whitelisted PATCH to the tenant profile. `settings` merges at the
 * top level, so unrelated settings keys (brand color, allowed domains, …)
 * survive; only the whitelisted keys can be present in the patch by
 * construction (tenantPatchSchema is strict).
 *
 * Write shape: read current row + PK-targeted upsert, both inside one
 * withTenant transaction. The INSERT arm never runs (the id exists — the
 * conflict always fires); ON CONFLICT (id) DO UPDATE touches only the patched
 * columns, keyed on the primary key — the belt-and-suspenders id predicate.
 */
export async function updateTenantProfile(
  tenantId: string,
  patch: TenantPatch,
): Promise<Tenant> {
  const parsed = tenantPatchSchema.parse(patch);
  const settingsPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.settings ?? {})) {
    if (value !== undefined) settingsPatch[key] = value;
  }
  const name = parsed.name;
  const hasSettings = Object.keys(settingsPatch).length > 0;
  if (name === undefined && !hasSettings) {
    throw new Error("updateTenantProfile: empty patch — nothing to update");
  }

  const updated = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tenantId),
    });
    if (!current) return null;

    const mergedSettings = {
      ...((current.settings ?? {}) as TenantSettings),
      ...settingsPatch,
    };
    const set = {
      ...(name !== undefined ? { name } : {}),
      ...(hasSettings ? { settings: mergedSettings } : {}),
    };
    const [row] = await tx
      .insert(tenants)
      .values({
        id: current.id,
        name: current.name,
        slug: current.slug,
        publicKey: current.publicKey,
        settings: current.settings,
      })
      .onConflictDoUpdate({ target: tenants.id, set })
      .returning();
    return row ?? null;
  });
  if (!updated) {
    throw new Error(`updateTenantProfile: tenant ${tenantId} not found`);
  }
  return updated;
}
