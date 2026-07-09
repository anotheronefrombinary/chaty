/**
 * RLS smoke test — run after migrate + seed:
 *
 *   pnpm --filter @chaty/db exec tsx src/rls-smoke.ts
 *
 * Connects as chaty_app (DATABASE_URL, RLS-bound) and proves the SPEC §3
 * isolation properties on live data:
 *   1. Under GUC = tenant A, only A's products are visible (and >0 rows).
 *   2. Under GUC = tenant A, an explicit query for B's rows returns nothing.
 *   3. Without the GUC, tenant-owned tables yield zero rows or an error.
 *   4. INSERT carrying tenant B's id under GUC = A is rejected (WITH CHECK).
 *   5. INSERT + DELETE for the *correct* tenant under its own GUC works.
 *
 * Exits non-zero on the first failed check.
 */
import { eq, inArray } from "drizzle-orm";
import "./env";
import { closePools, getAppDb, withTenant } from "./index";
import { products, tenants } from "./schema";

let failures = 0;

/**
 * drizzle 0.45 wraps driver errors in DrizzleQueryError with the pg error as
 * `cause` — flatten the chain so we can assert on the real Postgres message
 * and SQLSTATE (42501 = insufficient_privilege, raised by RLS WITH CHECK).
 */
function causeChain(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    parts.push(typeof code === "string" ? `[${code}] ${current.message}` : current.message);
    current = current.cause;
  }
  return parts.join(" <- ") || String(err);
}

function check(name: string, ok: boolean, detail?: string) {
  const status = ok ? "PASS" : "FAIL";
  console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

const appDb = getAppDb();

// tenants is not tenant-owned (no RLS) — the app role may resolve tenants
// by slug/public_key before any GUC exists.
const tenantRows = await appDb
  .select({ id: tenants.id, slug: tenants.slug })
  .from(tenants)
  .where(inArray(tenants.slug, ["acme-shoes", "beta-books"]));
const tenantA = tenantRows.find((t) => t.slug === "acme-shoes");
const tenantB = tenantRows.find((t) => t.slug === "beta-books");
if (!tenantA || !tenantB) {
  console.error("rls-smoke: seed tenants not found — run migrate + seed first.");
  await closePools();
  process.exit(1);
}

// 1. GUC = A → only A's products, and some exist.
const productsAsA = await withTenant(tenantA.id, (tx) =>
  tx.select({ id: products.id, tenantId: products.tenantId }).from(products),
);
check(
  "GUC=A sees A's products only",
  productsAsA.length > 0 && productsAsA.every((p) => p.tenantId === tenantA.id),
  `${productsAsA.length} rows, foreign rows: ${productsAsA.filter((p) => p.tenantId !== tenantA.id).length}`,
);

// 2. GUC = A, explicitly asking for B's rows → nothing.
const bRowsAsA = await withTenant(tenantA.id, (tx) =>
  tx.select({ id: products.id }).from(products).where(eq(products.tenantId, tenantB.id)),
);
check("GUC=A cannot read B's products", bRowsAsA.length === 0, `${bRowsAsA.length} rows`);

// 3. No GUC → zero rows or an error (current_setting without missing_ok raises).
try {
  const noGuc = await appDb.select({ id: products.id }).from(products);
  check("no GUC yields zero rows", noGuc.length === 0, `${noGuc.length} rows`);
} catch (err) {
  check("no GUC yields an error", true, causeChain(err));
}

// 4. INSERT with tenant B's id while GUC = A must fail (WITH CHECK).
try {
  await withTenant(tenantA.id, (tx) =>
    tx.insert(products).values({
      tenantId: tenantB.id,
      name: "rls-smoke cross-tenant plant",
      currency: "USD",
    }),
  );
  check("GUC=A cannot INSERT a tenant-B row", false, "insert unexpectedly succeeded");
  // Should be unreachable; clean up defensively so reruns stay honest.
  await withTenant(tenantB.id, (tx) =>
    tx.delete(products).where(eq(products.name, "rls-smoke cross-tenant plant")),
  );
} catch (err) {
  const chain = causeChain(err);
  check(
    "GUC=A cannot INSERT a tenant-B row",
    /row-level security/i.test(chain) || chain.includes("[42501]"),
    chain,
  );
}

// 5. Same-tenant write path works end to end.
const marker = `rls-smoke own-row ${Date.now()}`;
const inserted = await withTenant(tenantA.id, (tx) =>
  tx
    .insert(products)
    .values({ tenantId: tenantA.id, name: marker, currency: "USD" })
    .returning({ id: products.id }),
);
const deleted = await withTenant(tenantA.id, (tx) =>
  tx.delete(products).where(eq(products.name, marker)).returning({ id: products.id }),
);
check(
  "GUC=A can INSERT+DELETE its own row",
  inserted.length === 1 && deleted.length === 1,
  `inserted ${inserted.length}, deleted ${deleted.length}`,
);

await closePools();

if (failures > 0) {
  console.error(`rls-smoke: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("rls-smoke: all checks passed");
