/**
 * One-off go-live migration — run from @chaty/core (has drizzle + db + embeddings):
 *   set -a && . /var/chaty/.env && set +a
 *   pnpm --filter @chaty/core exec tsx scripts/golive.mts
 *
 * (1) Backfill tenants.litellm_key for tenants without one (existing tenants predate
 *     auto-provisioning). Idempotent. (2) Re-embed every chunk with the REAL provider —
 *     fake vectors are hash noise and content_hash is unchanged, so a re-sync would
 *     SKIP them; this forces it. Dims stay 1536 (frozen column).
 * BYPASSRLS ops handle: a platform migration over all tenants (sanctioned §3 use).
 */
import { eq } from "drizzle-orm";
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { chunks, tenants } from "@chaty/db/schema";
import { getEmbeddingClient } from "@chaty/core/embeddings";

const db = dangerouslyCrossTenantDb();
const BATCH = 64;
const BASE = process.env.LITELLM_BASE_URL!;
const MASTER = process.env.LITELLM_MASTER_KEY!;
const MODELS = (process.env.MODEL_ALLOWLIST ?? "gpt-4o-mini").split(",").map((s) => s.trim());

async function generateKey(tenantId: string): Promise<string | null> {
  try {
    const res = await fetch(`${BASE}/key/generate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${MASTER}`, "content-type": "application/json" },
      body: JSON.stringify({
        models: MODELS,
        key_alias: `tenant-${tenantId}`,
        max_budget: 5, // conservative until week-5 entitlement-derived budgets
        metadata: { tenant_id: tenantId },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) { console.log(`  key/generate ${res.status}: ${(await res.text()).slice(0, 120)}`); return null; }
    const body = (await res.json()) as { key?: string };
    return body.key ?? null;
  } catch (e) {
    console.log(`  key/generate error: ${(e as Error).message}`);
    return null;
  }
}

async function backfillKeys() {
  const rows = await db.select({ id: tenants.id, name: tenants.name, key: tenants.litellmKey }).from(tenants);
  let n = 0;
  for (const t of rows) {
    if (t.key) { console.log(`  key present: ${t.name}`); continue; }
    const key = await generateKey(t.id);
    if (key) { await db.update(tenants).set({ litellmKey: key }).where(eq(tenants.id, t.id)); n++; console.log(`  provisioned: ${t.name}`); }
    else console.log(`  FAILED (null): ${t.name}`);
  }
  console.log(`keys: ${n}/${rows.length} newly provisioned`);
}

async function reembed() {
  const client = getEmbeddingClient();
  console.log(`embeddings provider=${client.provider} model=${client.model} dims=${client.dims}`);
  if (client.provider !== "litellm") throw new Error("refusing to re-embed under a non-litellm provider");
  const all = await db.select({ id: chunks.id, content: chunks.content }).from(chunks);
  console.log(`re-embedding ${all.length} chunks (batch ${BATCH})…`);
  let done = 0;
  for (let i = 0; i < all.length; i += BATCH) {
    const slice = all.slice(i, i + BATCH);
    const vecs = await client.embedBatch(slice.map((c) => c.content));
    await db.transaction(async (tx) => {
      for (let j = 0; j < slice.length; j++) {
        await tx.update(chunks).set({ embedding: vecs[j]! }).where(eq(chunks.id, slice[j]!.id));
      }
    });
    done += slice.length;
    process.stdout.write(`\r  ${done}/${all.length}`);
  }
  console.log(`\nre-embedded ${done} chunks`);
}

console.log("=== go-live: virtual-key backfill ===");
await backfillKeys();
console.log("=== go-live: chunk re-embed ===");
await reembed();
console.log("DONE");
process.exit(0);
