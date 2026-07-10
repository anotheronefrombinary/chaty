/**
 * @chaty/core/facts — the SPEC §16.1 truth boundary.
 *
 * `business_facts` holds the most-asked questions as STRUCTURED data so the
 * agent never answers them from prose or from the model's memory:
 *   - get_business_facts(keys?) → these values verbatim
 *   - compute_delivery(destination) → resolves ONE zone in code and returns its
 *     single fee (NEVER let the model pick the zone/fee — §16.1/§16.4).
 *
 * Every unit of DB work runs inside withTenant (CLAUDE.md iron rule 2); each
 * carries a belt-and-suspenders tenant_id predicate (iron rule 4). Values are
 * zod-validated on write (schemas.ts); reads return them verbatim.
 *
 * This module is exported from the package root barrel (@chaty/core) because
 * the package.json `exports` map is frozen — the integrator adds the
 * "./facts" subpath later.
 */
import { businessFacts, withTenant } from "@chaty/db";
import { and, eq, inArray } from "drizzle-orm";
import { CoreError } from "../products/errors";
import { deliveryZonesSchema, parseBusinessFact } from "./schemas";

export * from "./schemas";

/** A stored fact as surfaced to the admin UI. */
export interface BusinessFactRow {
  key: string;
  value: unknown;
  updatedAt: string;
}

/**
 * Verbatim fact values for the agent's `get_business_facts` tool.
 *
 * Returns a map of key → stored value. When `keys` is given, only those keys
 * are read (and only the ones that exist are returned) — no validation of the
 * requested key shape, an unknown key simply yields nothing. Values are
 * returned exactly as stored (§16.1: structured facts, no RAG, no re-shaping).
 */
export async function getBusinessFacts(
  tenantId: string,
  keys?: readonly string[],
): Promise<Record<string, unknown>> {
  const filter =
    keys && keys.length > 0 ? [...new Set(keys)] : undefined;

  const rows = await withTenant(tenantId, (tx) =>
    tx.query.businessFacts.findMany({
      columns: { key: true, value: true },
      where: filter
        ? (f) => and(eq(f.tenantId, tenantId), inArray(f.key, filter))
        : (f) => eq(f.tenantId, tenantId),
    }),
  );

  const out: Record<string, unknown> = {};
  for (const row of rows) out[row.key] = row.value;
  return out;
}

/** All facts for a tenant, key-ordered — the admin "Business facts" card. */
export async function listBusinessFacts(
  tenantId: string,
): Promise<BusinessFactRow[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.query.businessFacts.findMany({
      where: (f) => eq(f.tenantId, tenantId),
      orderBy: (f, { asc }) => [asc(f.key)],
    }),
  );
  return rows.map((row) => ({
    key: row.key,
    value: row.value,
    updatedAt: row.updatedAt.toISOString(),
  }));
}

/**
 * Create or replace one fact. The (key, value) pair is validated against the
 * per-key shape (schemas.ts) BEFORE any DB work — a ZodError here becomes a 400
 * at the route. Upsert is keyed on the composite PK (tenant_id, key).
 */
export async function upsertBusinessFact(
  tenantId: string,
  key: string,
  value: unknown,
): Promise<BusinessFactRow> {
  const parsed = parseBusinessFact(key, value);

  const row = await withTenant(tenantId, async (tx) => {
    const [inserted] = await tx
      .insert(businessFacts)
      .values({
        tenantId,
        key: parsed.key,
        value: parsed.value,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [businessFacts.tenantId, businessFacts.key],
        set: { value: parsed.value, updatedAt: new Date() },
      })
      .returning();
    return inserted;
  });

  if (!row) {
    throw new CoreError(
      "validation",
      "upsertBusinessFact: upsert returned no row",
    );
  }
  return {
    key: row.key,
    value: row.value,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Remove one fact. Idempotent: deleting a missing (or malformed) key returns
 * { deleted: false } rather than erroring — DELETE is a no-op, not a 400.
 */
export async function deleteBusinessFact(
  tenantId: string,
  key: string,
): Promise<{ deleted: boolean }> {
  const deleted = await withTenant(tenantId, async (tx) => {
    const rows = await tx
      .delete(businessFacts)
      .where(and(eq(businessFacts.tenantId, tenantId), eq(businessFacts.key, key)))
      .returning({ key: businessFacts.key });
    return rows.length > 0;
  });
  return { deleted };
}

// ---------------------------------------------------------------------------
// compute_delivery — deterministic zone resolution (SPEC §16.1).
// ---------------------------------------------------------------------------

/**
 * Result of resolving a destination against the tenant's delivery_zones.
 *
 * - resolved   → exactly one zone matched; { zone, fee, days } is authoritative.
 * - ambiguous  → 2+ zones matched; the agent asks a clarifying question
 *                (candidates lists the matched zone names).
 * - unmatched  → no zone matched (reason "no_match"), or the tenant has no
 *                zones configured (reason "no_zones") → agent says so / offers
 *                a human. The model NEVER invents a fee — this is the single
 *                source (§16.1/§16.4).
 */
export type DeliveryResult =
  | { status: "resolved"; zone: string; fee: string; days: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "unmatched"; reason: "no_zones" | "no_match" };

/** Normalize a zone name / destination for matching: NFKC, trim, lowercase, collapse whitespace. */
function normalizeZoneName(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Resolve `destination` to exactly one delivery zone and return its fee — in
 * code, deterministically. Matching is an exact (normalized) equality on the
 * zone name OR any of its aliases; multiple distinct zones matching is
 * ambiguous, zero is unmatched. This is the ONLY place a delivery fee is
 * chosen — the model must call it, never guess (§16.1).
 */
export async function computeDelivery(
  tenantId: string,
  destination: string,
): Promise<DeliveryResult> {
  const target = normalizeZoneName(destination ?? "");
  if (target === "") return { status: "unmatched", reason: "no_match" };

  const facts = await getBusinessFacts(tenantId, ["delivery_zones"]);
  const parsed = deliveryZonesSchema.safeParse(facts.delivery_zones);
  const zones = parsed.success ? parsed.data : [];
  if (zones.length === 0) return { status: "unmatched", reason: "no_zones" };

  const matches = zones.filter((zone) => {
    if (normalizeZoneName(zone.zone) === target) return true;
    return (zone.aliases ?? []).some(
      (alias) => normalizeZoneName(alias) === target,
    );
  });

  if (matches.length === 1) {
    const zone = matches[0]!;
    return {
      status: "resolved",
      zone: zone.zone,
      fee: zone.fee,
      days: zone.days,
    };
  }
  if (matches.length > 1) {
    return { status: "ambiguous", candidates: matches.map((z) => z.zone) };
  }
  return { status: "unmatched", reason: "no_match" };
}
