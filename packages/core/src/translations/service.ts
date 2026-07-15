/**
 * §5 catalog translations service.
 *
 * The polymorphic `catalog_translations` table holds per-(entity, locale, field)
 * strings. Two sources coexist: `machine` (Google-filled, refreshed when the
 * SOURCE text changes) and `manual` (owner override — NEVER clobbered by the
 * job). `source_hash` is the sha256 of the SOURCE-language text a row was
 * translated from, so the nightly job re-translates exactly the rows whose
 * source drifted and nothing else.
 *
 * Feature is invisible when GOOGLE_TRANSLATE_API_KEY is absent: translateEntityDue
 * no-ops, enqueueTranslateBestEffort no-ops, getLocalizedFields simply finds no
 * rows and the agent keeps the source text.
 *
 * Every function opens its own withTenant transaction (iron rule 2); entity
 * tables are read with hand-written tenant_id predicates as belt on top of RLS.
 */
import { createHash } from "node:crypto";
import {
  brands,
  catalogTranslations,
  categories,
  incrementRateCounterBy,
  products,
  promotions,
  tenants,
  withTenant,
  type TenantTx,
} from "@chaty/db";
import { z } from "zod";
import { CoreError } from "../products/errors";
import { drizzleOperators } from "../products/operators";
import { sendJob } from "../queue";
import { googleTranslateBatch } from "./google";

// ---------------------------------------------------------------------------
// Shared schemas + helpers
// ---------------------------------------------------------------------------

/** §5 BCP-47 lowercase primary tag (+ optional subtags), 2-8 chars. */
export const localeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z]{2,8}(-[a-z0-9]{1,8})*$/);

export const translationEntityTypeSchema = z.enum(["product", "category", "brand", "promotion"]);
export type TranslationEntityType = z.output<typeof translationEntityTypeSchema>;

const translationFieldSchema = z.enum(["name", "description"]);

/** sha256 hex of the SOURCE-language text a translation row was derived from. */
export function sourceHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A translation row as returned to admin routes (§8 shape). */
export interface TranslationRow {
  locale: string;
  field: string;
  text: string;
  source: string;
  updatedAt: string;
}

const DEFAULT_DAILY_CAP = 20000;

function resolveDailyCap(env: Record<string, string | undefined>): number {
  const raw = env["TRANSLATE_DAILY_CAP"];
  if (raw === undefined) return DEFAULT_DAILY_CAP;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_DAILY_CAP;
}

/** The ≤10 enabled locales configured on the tenant (§6 settings.locales). */
async function readTenantLocalesTx(tx: TenantTx, tenantId: string): Promise<string[]> {
  const ops = drizzleOperators(tx);
  const rows = await tx
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(ops.eq(tenants.id, tenantId))
    .limit(1);
  const settings = rows[0]?.settings;
  const raw =
    typeof settings === "object" && settings !== null && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)["locales"]
      : undefined;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === "string") {
      const parsed = localeSchema.safeParse(v);
      if (parsed.success && !out.includes(parsed.data)) out.push(parsed.data);
    }
    if (out.length >= 10) break;
  }
  return out;
}

interface EntitySource {
  name: string | null;
  description: string | null;
}

/** Load the source name/description of an entity, or null when it is absent in-tenant. */
async function loadEntitySourceTx(
  tx: TenantTx,
  tenantId: string,
  entityType: TranslationEntityType,
  entityId: string,
): Promise<EntitySource | null> {
  const { and, eq } = drizzleOperators(tx);
  switch (entityType) {
    case "product": {
      const rows = await tx
        .select({ name: products.name, description: products.description })
        .from(products)
        .where(and(eq(products.id, entityId), eq(products.tenantId, tenantId)))
        .limit(1);
      return rows[0] ?? null;
    }
    case "category": {
      const rows = await tx
        .select({ name: categories.name, description: categories.description })
        .from(categories)
        .where(and(eq(categories.id, entityId), eq(categories.tenantId, tenantId)))
        .limit(1);
      return rows[0] ?? null;
    }
    case "brand": {
      const rows = await tx
        .select({ name: brands.name, description: brands.description })
        .from(brands)
        .where(and(eq(brands.id, entityId), eq(brands.tenantId, tenantId)))
        .limit(1);
      return rows[0] ?? null;
    }
    case "promotion": {
      const rows = await tx
        .select({ name: promotions.name })
        .from(promotions)
        .where(and(eq(promotions.id, entityId), eq(promotions.tenantId, tenantId)))
        .limit(1);
      // Promotions carry no description column.
      return rows[0] ? { name: rows[0].name, description: null } : null;
    }
  }
}

/**
 * Shared in-tenant existence check (putManualTranslation + listEntityTranslations):
 * a missing/foreign entity throws not_found (routes map it to the §8 uniform 404).
 * Returns the source row so putManualTranslation can hash the current source text.
 */
async function assertEntityInTenantTx(
  tx: TenantTx,
  tenantId: string,
  entityType: TranslationEntityType,
  entityId: string,
): Promise<EntitySource> {
  const src = await loadEntitySourceTx(tx, tenantId, entityType, entityId);
  if (src === null) {
    throw new CoreError("not_found", `${entityType} ${entityId} not found`);
  }
  return src;
}

// ---------------------------------------------------------------------------
// translateEntityDue — the machine-translation refresh for ONE entity
// ---------------------------------------------------------------------------

export interface TranslateDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: Date;
}

export interface TranslateResult {
  translated: number;
  skipped: number;
  capped: boolean;
}

const TRANSLATE_FIELDS = ["name", "description"] as const;

/**
 * Refresh machine translations for ONE entity across the tenant's enabled
 * locales. No-op (feature invisible) when the API key is unset, no locales are
 * configured, or the entity is gone (its orphan rows are pruned then). Manual
 * rows are never touched; machine rows are re-translated only when their source
 * hash drifted. The daily character cap fails closed (capped:true, no fetch).
 */
export async function translateEntityDue(
  tenantId: string,
  entityType: TranslationEntityType,
  entityId: string,
  deps: TranslateDeps = {},
): Promise<TranslateResult> {
  const env = deps.env ?? process.env;
  const apiKey = env["GOOGLE_TRANSLATE_API_KEY"];
  if (!apiKey) return { translated: 0, skipped: 0, capped: false };
  const fetchImpl = deps.fetchImpl ?? fetch;

  return withTenant(tenantId, async (tx) => {
    const { and, eq, sql } = drizzleOperators(tx);

    const locales = await readTenantLocalesTx(tx, tenantId);
    if (locales.length === 0) return { translated: 0, skipped: 0, capped: false };

    const src = await loadEntitySourceTx(tx, tenantId, entityType, entityId);
    if (src === null) {
      await pruneOrphanTranslationsTx(tx, tenantId);
      return { translated: 0, skipped: 0, capped: false };
    }

    // Existing rows keyed by `${locale}:${field}`.
    const existingRows = await tx
      .select({
        locale: catalogTranslations.locale,
        field: catalogTranslations.field,
        source: catalogTranslations.source,
        sourceHash: catalogTranslations.sourceHash,
      })
      .from(catalogTranslations)
      .where(
        and(
          eq(catalogTranslations.tenantId, tenantId),
          eq(catalogTranslations.entityType, entityType),
          eq(catalogTranslations.entityId, entityId),
        ),
      );
    const existing = new Map<string, { source: string; sourceHash: string }>();
    for (const r of existingRows) {
      existing.set(`${r.locale}:${r.field}`, { source: r.source, sourceHash: r.sourceHash });
    }

    interface Due {
      locale: string;
      field: string;
      sourceText: string;
      hash: string;
    }
    const due: Due[] = [];
    let skipped = 0;
    for (const locale of locales) {
      for (const field of TRANSLATE_FIELDS) {
        const sourceText = src[field];
        if (sourceText === null || sourceText.trim() === "") continue; // no source → not a candidate
        const hash = sourceHash(sourceText);
        const row = existing.get(`${locale}:${field}`);
        if (row !== undefined) {
          // Manual rows are never clobbered; up-to-date machine rows are skipped.
          if (row.source !== "machine" || row.sourceHash === hash) {
            skipped++;
            continue;
          }
        }
        due.push({ locale, field, sourceText, hash });
      }
    }
    if (due.length === 0) return { translated: 0, skipped, capped: false };

    // Daily cap counts CHARACTERS of this batch; fail closed without calling Google.
    const cap = resolveDailyCap(env);
    const chars = due.reduce((sum, d) => sum + d.sourceText.length, 0);
    const gate = await incrementRateCounterBy(`translate:tenant:${tenantId}`, 86_400, cap, chars);
    if (gate.allowed === false) return { translated: 0, skipped, capped: true };

    // One Google call per locale (its fields batched together).
    let translated = 0;
    const byLocale = new Map<string, Due[]>();
    for (const d of due) {
      const list = byLocale.get(d.locale) ?? [];
      list.push(d);
      byLocale.set(d.locale, list);
    }
    for (const [locale, items] of byLocale) {
      const texts = items.map((i) => i.sourceText);
      const out = await googleTranslateBatch(texts, locale, apiKey, fetchImpl);
      if (out === null) continue; // soft fail — the nightly sweep retries
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const text = out[i] ?? "";
        await tx.execute(sql`
          insert into catalog_translations
            (tenant_id, entity_type, entity_id, locale, field, text, source, source_hash)
          values (${tenantId}, ${entityType}, ${entityId}, ${locale}, ${item.field}, ${text}, 'machine', ${item.hash})
          on conflict (tenant_id, entity_type, entity_id, locale, field)
          do update set text = excluded.text, source = 'machine',
                        source_hash = excluded.source_hash, updated_at = now()
          where catalog_translations.source = 'machine'`);
        translated++;
      }
    }
    return { translated, skipped, capped: false };
  });
}

export interface SweepTenantResult {
  translated: number;
  capped: boolean;
}

/**
 * Nightly per-tenant reconcile (§5): re-translate every catalog entity whose
 * source drifted, then prune orphan rows. No-op when the feature is off. Stops
 * early once the tenant's daily character cap is hit (further work would only
 * burn DB reads). Called by the catalog_translate nightly-sweep handler.
 */
export async function sweepTenantTranslations(
  tenantId: string,
  deps: TranslateDeps = {},
): Promise<SweepTenantResult> {
  const env = deps.env ?? process.env;
  if (!env["GOOGLE_TRANSLATE_API_KEY"]) return { translated: 0, capped: false };

  const entities = await withTenant(tenantId, async (tx) => {
    const { sql } = drizzleOperators(tx);
    const res = await tx.execute<{ entity_type: string; entity_id: string }>(sql`
      select 'product'::text   as entity_type, id::text as entity_id from products    where tenant_id = ${tenantId}
      union all select 'category',  id::text from categories where tenant_id = ${tenantId}
      union all select 'brand',     id::text from brands     where tenant_id = ${tenantId}
      union all select 'promotion', id::text from promotions where tenant_id = ${tenantId}`);
    return res.rows;
  });

  let translated = 0;
  let capped = false;
  for (const e of entities) {
    const r = await translateEntityDue(
      tenantId,
      e.entity_type as TranslationEntityType,
      e.entity_id,
      deps,
    );
    translated += r.translated;
    if (r.capped) {
      capped = true;
      break; // daily cap reached — stop this tenant's sweep
    }
  }
  await withTenant(tenantId, async (tx) => {
    await pruneOrphanTranslationsTx(tx, tenantId);
  });
  return { translated, capped };
}

// ---------------------------------------------------------------------------
// getLocalizedFields — the read side (agent tools, §5 substitution)
// ---------------------------------------------------------------------------

/**
 * Batch-load localized name/description for many entities of ONE type in a
 * single locale. Matching is exact tag then primary subtag (`'ka-ge'` also
 * matches a `'ka'` row); exact rows win per (id, field).
 */
export async function getLocalizedFields(
  tenantId: string,
  entityType: TranslationEntityType,
  ids: string[],
  locale: string,
): Promise<Map<string, { name?: string; description?: string }>> {
  const out = new Map<string, { name?: string; description?: string }>();
  if (ids.length === 0) return out;
  const exact = locale.trim().toLowerCase();
  const primary = exact.split("-")[0]!;

  return withTenant(tenantId, async (tx) => {
    const { and, eq, inArray, or } = drizzleOperators(tx);
    const rows = await tx
      .select({
        entityId: catalogTranslations.entityId,
        field: catalogTranslations.field,
        text: catalogTranslations.text,
        locale: catalogTranslations.locale,
      })
      .from(catalogTranslations)
      .where(
        and(
          eq(catalogTranslations.tenantId, tenantId),
          eq(catalogTranslations.entityType, entityType),
          inArray(catalogTranslations.entityId, ids),
          or(eq(catalogTranslations.locale, exact), eq(catalogTranslations.locale, primary)),
        ),
      );

    // Exact rows win over primary-subtag rows per (id, field).
    const exactPick = new Map<string, string>();
    const primaryPick = new Map<string, string>();
    for (const r of rows) {
      if (r.field !== "name" && r.field !== "description") continue;
      const key = `${r.entityId}:${r.field}`;
      if (r.locale === exact) exactPick.set(key, r.text);
      else if (r.locale === primary) primaryPick.set(key, r.text);
    }
    for (const id of ids) {
      const name = exactPick.get(`${id}:name`) ?? primaryPick.get(`${id}:name`);
      const description =
        exactPick.get(`${id}:description`) ?? primaryPick.get(`${id}:description`);
      if (name !== undefined || description !== undefined) {
        out.set(id, {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
        });
      }
    }
    return out;
  });
}

// ---------------------------------------------------------------------------
// Manual overrides + admin listing (Task 16 routes)
// ---------------------------------------------------------------------------

export const putManualTranslationSchema = z.strictObject({
  entityType: translationEntityTypeSchema,
  entityId: z.uuid(),
  locale: localeSchema,
  field: translationFieldSchema,
  text: z.string().trim().min(1).max(20000),
});
export type PutManualTranslationInput = z.output<typeof putManualTranslationSchema>;

/**
 * Owner override: upsert a `manual` translation row. The locale must be one of
 * the tenant's enabled locales (else validation → 400) and the entity must
 * exist in-tenant (else not_found → 404). `source_hash` is recomputed from the
 * CURRENT source text so a later machine sweep treats the row as up-to-date and
 * never clobbers it. Returns the upserted row.
 */
export async function putManualTranslation(
  tenantId: string,
  rawInput: unknown,
): Promise<TranslationRow> {
  const input = putManualTranslationSchema.parse(rawInput);
  return withTenant(tenantId, async (tx) => {
    const { sql } = drizzleOperators(tx);
    const locales = await readTenantLocalesTx(tx, tenantId);
    if (!locales.includes(input.locale)) {
      throw new CoreError(
        "validation",
        `locale "${input.locale}" is not one of the tenant's enabled locales`,
      );
    }
    const src = await assertEntityInTenantTx(tx, tenantId, input.entityType, input.entityId);
    const sourceText = input.field === "name" ? src.name : src.description;
    const hash = sourceHash(sourceText ?? "");
    const result = await tx.execute<{
      locale: string;
      field: string;
      text: string;
      source: string;
      updated_at: Date | string;
    }>(sql`
      insert into catalog_translations
        (tenant_id, entity_type, entity_id, locale, field, text, source, source_hash)
      values (${tenantId}, ${input.entityType}, ${input.entityId}, ${input.locale},
              ${input.field}, ${input.text}, 'manual', ${hash})
      on conflict (tenant_id, entity_type, entity_id, locale, field)
      do update set text = excluded.text, source = 'manual',
                    source_hash = excluded.source_hash, updated_at = now()
      returning locale, field, text, source, updated_at`);
    const row = result.rows[0]!;
    return {
      locale: row.locale,
      field: row.field,
      text: row.text,
      source: row.source,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
}

export const translationKeySchema = z.strictObject({
  entityType: translationEntityTypeSchema,
  entityId: z.uuid(),
  locale: localeSchema,
  field: translationFieldSchema,
});
export type TranslationKey = z.output<typeof translationKeySchema>;

/**
 * Revert a manual override to machine: delete the row at this key. The next
 * machine sweep re-fills it. Returns the number of rows removed.
 */
export async function deleteTranslation(tenantId: string, rawKey: unknown): Promise<number> {
  const key = translationKeySchema.parse(rawKey);
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    const deleted = await tx
      .delete(catalogTranslations)
      .where(
        and(
          eq(catalogTranslations.tenantId, tenantId),
          eq(catalogTranslations.entityType, key.entityType),
          eq(catalogTranslations.entityId, key.entityId),
          eq(catalogTranslations.locale, key.locale),
          eq(catalogTranslations.field, key.field),
        ),
      )
      .returning({ id: catalogTranslations.id });
    return deleted.length;
  });
}

/**
 * List all translation rows for one entity. Performs the SAME in-tenant
 * existence check as putManualTranslation — a missing/foreign entity throws
 * not_found (route → 404); an existing entity with zero rows returns [].
 */
export async function listEntityTranslations(
  tenantId: string,
  entityType: TranslationEntityType,
  entityId: string,
): Promise<TranslationRow[]> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators(tx);
    await assertEntityInTenantTx(tx, tenantId, entityType, entityId);
    const rows = await tx
      .select({
        locale: catalogTranslations.locale,
        field: catalogTranslations.field,
        text: catalogTranslations.text,
        source: catalogTranslations.source,
        updatedAt: catalogTranslations.updatedAt,
      })
      .from(catalogTranslations)
      .where(
        and(
          eq(catalogTranslations.tenantId, tenantId),
          eq(catalogTranslations.entityType, entityType),
          eq(catalogTranslations.entityId, entityId),
        ),
      );
    return rows.map((r) => ({
      locale: r.locale,
      field: r.field,
      text: r.text,
      source: r.source,
      updatedAt: r.updatedAt.toISOString(),
    }));
  });
}

/**
 * Polymorphic orphan cleanup: delete every translation row whose entity id no
 * longer exists in-tenant (the table has no FK on entity_id by design). Runs
 * inside a caller-owned withTenant tx.
 */
export async function pruneOrphanTranslationsTx(tx: TenantTx, tenantId: string): Promise<number> {
  const { sql } = drizzleOperators(tx);
  const res = await tx.execute(sql`
    delete from catalog_translations ct
     where ct.tenant_id = ${tenantId}
       and (
         (ct.entity_type = 'product'   and not exists (select 1 from products    e where e.id = ct.entity_id and e.tenant_id = ${tenantId})) or
         (ct.entity_type = 'category'  and not exists (select 1 from categories  e where e.id = ct.entity_id and e.tenant_id = ${tenantId})) or
         (ct.entity_type = 'brand'     and not exists (select 1 from brands      e where e.id = ct.entity_id and e.tenant_id = ${tenantId})) or
         (ct.entity_type = 'promotion' and not exists (select 1 from promotions  e where e.id = ct.entity_id and e.tenant_id = ${tenantId}))
       )`);
  return res.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// Best-effort enqueue on write
// ---------------------------------------------------------------------------

/**
 * Enqueue a machine-translation refresh after a catalog write. No-op unless the
 * feature is configured; a queue hiccup NEVER breaks the write (best-effort,
 * post-commit). singletonKey de-dupes rapid successive edits of one entity.
 */
export async function enqueueTranslateBestEffort(
  tenantId: string,
  entityType: TranslationEntityType,
  entityId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!env["GOOGLE_TRANSLATE_API_KEY"]) return;
  try {
    await sendJob(
      "catalog_translate",
      { tenantId, entityType, entityId },
      { singletonKey: `${entityType}:${entityId}` },
    );
  } catch {
    // A queue hiccup must never fail a catalog write.
  }
}
