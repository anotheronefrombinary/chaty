/**
 * Tag palette API — DB-backed tests against the live `chaty` database (RLS is a
 * DB property, not mockable). Each test provisions its own throwaway tenants and
 * deletes them afterward (FK cascade cleans the children); seed data is never
 * touched. Proves the §11.4 contract: quick-tag seeding, custom-tag create
 * (idempotent by name), delete, and — the load-bearing part — tenant isolation:
 * tenant B can neither see nor delete tenant A's tags (a foreign id reads as a
 * uniform 404, §3 item 4).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "@chaty/core";
import { closePools, getAppDb, tenants } from "@chaty/db";
import { GuardError } from "../../../../lib/guard";
import { QUICK_TAGS, createTag, deleteTag, listTags } from "./_lib";

const createdTenantIds: string[] = [];

async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Tags Test ${suffix}`,
      slug: `tags-test-${suffix}`,
      publicKey: `pk_test_tags_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return row.id;
}

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL unset — load /var/chaty/.env");
});

afterAll(async () => {
  const { inArray } = drizzleOperators();
  if (createdTenantIds.length > 0) {
    await getAppDb().delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("tag palette", () => {
  it("seeds the four quick tags on first read", async () => {
    const tid = await createTenant();
    const items = await listTags(tid);
    const kinds = items.map((t) => t.kind).sort();
    expect(kinds).toEqual(["complaint", "lead", "spam", "vip"]);
    // Quick-tags-first ordering: lead, vip, complaint, spam.
    expect(items.map((t) => t.kind)).toEqual(["lead", "vip", "complaint", "spam"]);
    expect(items.every((t) => QUICK_TAGS.some((q) => q.name === t.name))).toBe(true);
  });

  it("does not resurrect a deleted quick tag on the next read", async () => {
    const tid = await createTenant();
    const seeded = await listTags(tid);
    const lead = seeded.find((t) => t.kind === "lead");
    expect(lead).toBeDefined();
    await deleteTag(tid, lead!.id);
    const after = await listTags(tid);
    expect(after.some((t) => t.kind === "lead")).toBe(false);
    expect(after).toHaveLength(3);
  });

  it("creates a custom tag and is idempotent by name", async () => {
    const tid = await createTenant();
    const a = await createTag(tid, { name: "Wholesale", color: "#123456" });
    expect(a.kind).toBe("custom");
    expect(a.color).toBe("#123456");
    // Same name again returns the existing row rather than a duplicate.
    const b = await createTag(tid, { name: "Wholesale", color: "#654321" });
    expect(b.id).toBe(a.id);
    const items = await listTags(tid);
    expect(items.filter((t) => t.name === "Wholesale")).toHaveLength(1);
  });

  it("deletes a tag", async () => {
    const tid = await createTenant();
    const tag = await createTag(tid, { name: "Temp" });
    await deleteTag(tid, tag.id);
    const items = await listTags(tid);
    expect(items.some((t) => t.id === tag.id)).toBe(false);
  });

  it("isolates palettes per tenant — B never sees A's custom tag", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const secret = await createTag(a, { name: "Tenant-A-Only" });
    const bItems = await listTags(b);
    expect(bItems.some((t) => t.id === secret.id)).toBe(false);
    expect(bItems.some((t) => t.name === "Tenant-A-Only")).toBe(false);
  });

  it("cannot delete another tenant's tag — uniform 404 (RLS)", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const tagA = await createTag(a, { name: "A-owned" });
    // B deleting A's tag id: foreign row is invisible → GuardError(404).
    await expect(deleteTag(b, tagA.id)).rejects.toBeInstanceOf(GuardError);
    // And it survives in A.
    const aItems = await listTags(a);
    expect(aItems.some((t) => t.id === tagA.id)).toBe(true);
  });

  it("404s a malformed tag id on delete", async () => {
    const a = await createTenant();
    await expect(deleteTag(a, "not-a-uuid")).rejects.toBeInstanceOf(GuardError);
  });
});
