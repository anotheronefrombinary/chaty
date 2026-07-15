/**
 * DB-backed §5 catalog-translations service tests — throwaway tenant per case
 * (DATABASE_URL from /var/chaty/.env → chaty_test locally/CI, RLS-bound
 * chaty_app role). A fake fetchImpl (uppercase-echo) stands in for Google v2, so
 * no network is touched. Same throwaway-tenant pattern as taxonomy tests.
 */
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { closePools, getAppDb, tenants, withTenant } from "@chaty/db";
import { createProduct, listProducts } from "../products/service";
import { drizzleOperators } from "../products/operators";
import {
  deleteTranslation,
  getLocalizedFields,
  listEntityTranslations,
  putManualTranslation,
  sourceHash,
  translateEntityDue,
  type TranslateDeps,
} from "./service";

const db = getAppDb();

async function makeTenant(locales: string[] = ["ka", "ru"]): Promise<string> {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values({
      name: "Translations Test Shop",
      slug: `translations-test-${suffix}`,
      publicKey: `pk_test_translations_${suffix}`,
      settings: { currency: "usd", locales },
    })
    .returning({ id: tenants.id });
  return rows[0]!.id;
}

/** Uppercase-echo Google v2 stand-in; records each request body's `q`. */
function fakeFetch(calls: string[][] = []): { fetchImpl: typeof fetch; calls: string[][] } {
  const fetchImpl = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { q: string[] };
    calls.push(body.q);
    const translations = body.q.map((t) => ({ translatedText: String(t).toUpperCase() }));
    return { ok: true, json: async () => ({ data: { translations } }) };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const KEY_ENV = { GOOGLE_TRANSLATE_API_KEY: "test-key" } as Record<string, string | undefined>;

function depsWith(fetchImpl: typeof fetch, extraEnv: Record<string, string | undefined> = {}): TranslateDeps {
  return { fetchImpl, env: { ...KEY_ENV, ...extraEnv } };
}

/** Read raw translation rows (source_hash not exposed by listEntityTranslations). */
async function rawRows(
  tenantId: string,
  entityId: string,
): Promise<Array<{ locale: string; field: string; text: string; source: string; source_hash: string }>> {
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute<{
      locale: string;
      field: string;
      text: string;
      source: string;
      source_hash: string;
    }>(
      `select locale, field, text, source, source_hash from catalog_translations
        where entity_id = '${entityId}' order by locale, field`,
    );
    return res.rows;
  });
}

const createdTenants: string[] = [];
async function tenantWithLocales(locales?: string[]): Promise<string> {
  const id = await makeTenant(locales);
  createdTenants.push(id);
  return id;
}

afterAll(async () => {
  if (createdTenants.length > 0) {
    const { inArray } = drizzleOperators(db);
    await db.delete(tenants).where(inArray(tenants.id, createdTenants));
  }
  await closePools();
});

describe("translateEntityDue", () => {
  it("(a) no API key → no-op, writes nothing", async () => {
    const tenantId = await tenantWithLocales();
    const p = await createProduct(tenantId, { name: "Keyless", variants: [{ price: "5.00" }] });
    const res = await translateEntityDue(tenantId, "product", p.id, { env: {} });
    expect(res).toEqual({ translated: 0, skipped: 0, capped: false });
    expect(await rawRows(tenantId, p.id)).toEqual([]);
  });

  it("(b) writes machine rows with the correct source_hash", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, {
      name: "Widget",
      description: "A nice widget",
      variants: [{ price: "5.00" }],
    });
    const { fetchImpl } = fakeFetch();
    const res = await translateEntityDue(tenantId, "product", p.id, depsWith(fetchImpl));
    expect(res.translated).toBe(2);
    const rows = await rawRows(tenantId, p.id);
    const name = rows.find((r) => r.field === "name")!;
    const desc = rows.find((r) => r.field === "description")!;
    expect(name).toMatchObject({ locale: "ka", source: "machine", text: "WIDGET" });
    expect(name.source_hash).toBe(sourceHash("Widget"));
    expect(desc).toMatchObject({ source: "machine", text: "A NICE WIDGET" });
    expect(desc.source_hash).toBe(sourceHash("A nice widget"));
  });

  it("(c) source change retranslates machine rows; manual rows survive", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, { name: "Original Name", variants: [{ price: "5.00" }] });
    const { fetchImpl } = fakeFetch();
    await translateEntityDue(tenantId, "product", p.id, depsWith(fetchImpl));

    // Manual override for ka:name.
    await putManualTranslation(tenantId, {
      entityType: "product",
      entityId: p.id,
      locale: "ka",
      field: "name",
      text: "Manual KA",
    });

    // Change the source name, then re-run the job.
    await withTenant(tenantId, (tx) =>
      tx.execute(`update products set name = 'New Name' where id = '${p.id}'`),
    );
    const res = await translateEntityDue(tenantId, "product", p.id, depsWith(fetchImpl));
    expect(res.skipped).toBeGreaterThanOrEqual(1); // manual ka:name skipped

    const rows = await rawRows(tenantId, p.id);
    const name = rows.find((r) => r.field === "name")!;
    expect(name.source).toBe("manual");
    expect(name.text).toBe("Manual KA"); // never clobbered
  });

  it("(d) daily cap → capped:true, no fetch calls", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, {
      name: "A product with a long enough name",
      variants: [{ price: "5.00" }],
    });
    const { fetchImpl, calls } = fakeFetch();
    const res = await translateEntityDue(tenantId, "product", p.id, depsWith(fetchImpl, { TRANSLATE_DAILY_CAP: "10" }));
    expect(res.capped).toBe(true);
    expect(res.translated).toBe(0);
    expect(calls).toHaveLength(0);
    expect(await rawRows(tenantId, p.id)).toEqual([]);
  });
});

describe("getLocalizedFields", () => {
  it("(e) primary-subtag fallback: 'ka-ge' matches a 'ka' row", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, { name: "Bag", variants: [{ price: "5.00" }] });
    await putManualTranslation(tenantId, {
      entityType: "product",
      entityId: p.id,
      locale: "ka",
      field: "name",
      text: "ჩანთა",
    });
    const map = await getLocalizedFields(tenantId, "product", [p.id], "ka-ge");
    expect(map.get(p.id)?.name).toBe("ჩანთა");
  });
});

describe("search parity", () => {
  it("(f) listProducts finds a product by its translated name (query-side parity)", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, { name: "Widget", variants: [{ price: "5.00" }] });
    await putManualTranslation(tenantId, {
      entityType: "product",
      entityId: p.id,
      locale: "ka",
      field: "name",
      text: "translatedwidgetxyz",
    });
    const result = await listProducts(tenantId, { search: "translatedwidgetxyz" });
    expect(result.items.some((i) => i.id === p.id)).toBe(true);
  });
});

describe("manual overrides + listing contracts (Task 16 matrix)", () => {
  it("(g) putManualTranslation: bad locale → validation, missing entity → not_found", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, { name: "Contract", variants: [{ price: "5.00" }] });

    // Locale not among tenant.settings.locales.
    await expect(
      putManualTranslation(tenantId, {
        entityType: "product",
        entityId: p.id,
        locale: "de",
        field: "name",
        text: "Ware",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Nonexistent entity id (valid locale).
    await expect(
      putManualTranslation(tenantId, {
        entityType: "product",
        entityId: randomUUID(),
        locale: "ka",
        field: "name",
        text: "x",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("listEntityTranslations: foreign entity → not_found; existing empty → []", async () => {
    const tenantId = await tenantWithLocales(["ka"]);
    const p = await createProduct(tenantId, { name: "Lister", variants: [{ price: "5.00" }] });

    await expect(
      listEntityTranslations(tenantId, "product", randomUUID()),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(await listEntityTranslations(tenantId, "product", p.id)).toEqual([]);

    // After a manual put, the row lists; after delete, it is gone.
    await putManualTranslation(tenantId, {
      entityType: "product",
      entityId: p.id,
      locale: "ka",
      field: "name",
      text: "ჩამონათვალი",
    });
    const listed = await listEntityTranslations(tenantId, "product", p.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ locale: "ka", field: "name", source: "manual" });

    const removed = await deleteTranslation(tenantId, {
      entityType: "product",
      entityId: p.id,
      locale: "ka",
      field: "name",
    });
    expect(removed).toBe(1);
    expect(await listEntityTranslations(tenantId, "product", p.id)).toEqual([]);
  });
});
