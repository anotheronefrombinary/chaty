/**
 * Widget public-key rotation (SPEC §15.2 Settings — "public key"; §6 the
 * widget/auth paths resolve a tenant by public_key). Not a route file: the write
 * lives here so it is unit-testable without the `@/lib/guard` path alias (vitest
 * does not resolve it — see the sibling *.test.ts and the widget.test.ts pattern).
 *
 * Rotating the key is a DANGER action: every already-installed embed carries the
 * OLD `data-key`, so `GET /v1/widget/config?key=…` and `POST /v1/chat` stop
 * resolving the tenant for the old key the instant this commits — the tenant
 * must re-paste the new snippet. It does NOT touch litellm_key/credit_balance, so
 * the agent itself keeps working; only the public embeds are invalidated.
 *
 * public_key format matches provisioning (createTenantForUser): `pk_live_` + 24
 * random bytes hex. The column has a UNIQUE index, so a collision (astronomically
 * unlikely) retries with a fresh key — mirroring the provisioning retry loop.
 */
import { tenants, withTenant } from "@chaty/db";

type TenantRow = typeof tenants.$inferSelect;

const ROTATE_ATTEMPTS = 5;

/** `pk_live_` + 48 hex chars, from the Web Crypto CSPRNG (global in Node 24). */
export function newPublicKey(): string {
  const buf = new Uint8Array(24);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  return `pk_live_${hex}`;
}

/** Walks .cause chains looking for a Postgres unique_violation (23505). */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current != null; depth++) {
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

/**
 * Assign the tenant a brand-new public_key and return the updated row. One
 * withTenant transaction (iron rule 2); PK-targeted upsert whose INSERT arm never
 * runs (the id conflict always fires) and whose DO UPDATE touches only
 * public_key — identical write shape to updateTenantProfile / writeWidgetSettings.
 */
export async function regenerateTenantPublicKey(tenantId: string): Promise<TenantRow> {
  let lastError: unknown;
  for (let attempt = 0; attempt < ROTATE_ATTEMPTS; attempt++) {
    const publicKey = newPublicKey();
    try {
      const updated = await withTenant(tenantId, async (tx) => {
        const current = await tx.query.tenants.findFirst({
          where: (t, { eq }) => eq(t.id, tenantId),
        });
        if (!current) return null;
        const [row] = await tx
          .insert(tenants)
          .values({
            id: current.id,
            name: current.name,
            slug: current.slug,
            publicKey: current.publicKey,
            settings: current.settings,
          })
          .onConflictDoUpdate({ target: tenants.id, set: { publicKey } })
          .returning();
        return row ?? null;
      });
      if (!updated) {
        throw new Error(`regenerateTenantPublicKey: tenant ${tenantId} not found`);
      }
      return updated;
    } catch (error) {
      if (isUniqueViolation(error)) {
        lastError = error;
        continue; // public_key collision — retry with a fresh key
      }
      throw error;
    }
  }
  throw new Error(
    `regenerateTenantPublicKey: could not allocate a unique public_key for ${tenantId}`,
    { cause: lastError },
  );
}
