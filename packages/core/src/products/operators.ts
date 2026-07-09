/**
 * Drizzle operator bag for query building.
 *
 * drizzle-orm is now a declared dependency of @chaty/core (same pinned
 * version as @chaty/db, so SQL objects stay instance-compatible with the
 * withTenant transaction handles). `getOperators()` is the public export
 * drizzle itself injects into relational-query `where` callbacks — using it
 * keeps the exact operator-bag shape the services were written against.
 *
 * Historical note: before the dependency landed, this file captured the bag
 * at runtime through a relational-query callback; the static import replaced
 * that workaround. The `source` parameter is kept (and ignored) so call
 * sites read as "operators for this tx/db" and stay unchanged.
 */
import { getOperators } from "drizzle-orm";
import type { Db, TenantTx } from "@chaty/db";

/** Anything that exposes drizzle's relational query API (db or transaction). */
export type QuerySource = Pick<Db, "query"> | Pick<TenantTx, "query">;

/** The full drizzle operator bag: and, eq, ilike, inArray, or, sql, ... */
export type Operators = ReturnType<typeof getOperators>;
/** A built SQL expression (what `eq(...)` returns; accepted by `.where()`). */
export type SqlExpr = ReturnType<Operators["eq"]>;

const operators: Operators = getOperators();

export function drizzleOperators(_source?: QuerySource): Operators {
  return operators;
}
