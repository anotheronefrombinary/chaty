/**
 * DB-backed tests for the SPEC §16.1 business-facts service + compute_delivery.
 * Runs against the local Postgres (DATABASE_URL, RLS-bound chaty_app role)
 * using throwaway tenants; everything is removed in afterAll via the tenants
 * FK cascade — same shape as products/service.test.ts.
 */
import { closePools, getAppDb, tenants } from "@chaty/db";
import { inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  computeDelivery,
  deleteBusinessFact,
  getBusinessFacts,
  listBusinessFacts,
  upsertBusinessFact,
} from "./index";

const db = getAppDb();
let tenantId: string;
/** Second tenant proves RLS isolation: its facts never leak into tenantId's reads. */
let otherTenantId: string;

beforeAll(async () => {
  const suffix = randomUUID();
  const rows = await db
    .insert(tenants)
    .values([
      {
        name: "Facts Test Shop",
        slug: `facts-test-${suffix}`,
        publicKey: `pk_test_facts_${suffix}`,
        settings: { currency: "GEL" },
      },
      {
        name: "Facts Other Shop",
        slug: `facts-other-${suffix}`,
        publicKey: `pk_test_facts_other_${suffix}`,
        settings: { currency: "USD" },
      },
    ])
    .returning({ id: tenants.id });
  tenantId = rows[0]!.id;
  otherTenantId = rows[1]!.id;
});

afterAll(async () => {
  await db.delete(tenants).where(inArray(tenants.id, [tenantId, otherTenantId]));
  await closePools();
});

describe("upsert / get / list / delete", () => {
  it("upserts and returns known-key facts verbatim", async () => {
    await upsertBusinessFact(tenantId, "address", "12 Rustaveli Ave, Tbilisi");
    await upsertBusinessFact(tenantId, "phone", "+995 555 12 34 56");
    await upsertBusinessFact(tenantId, "payment_methods", ["cash", "card"]);

    const facts = await getBusinessFacts(tenantId);
    expect(facts.address).toBe("12 Rustaveli Ave, Tbilisi");
    expect(facts.phone).toBe("+995 555 12 34 56");
    expect(facts.payment_methods).toEqual(["cash", "card"]);
  });

  it("filters by requested keys and ignores unknown/absent ones", async () => {
    const facts = await getBusinessFacts(tenantId, ["phone", "not_a_key"]);
    expect(Object.keys(facts)).toEqual(["phone"]);
    expect(facts.phone).toBe("+995 555 12 34 56");
  });

  it("upsert replaces an existing key (composite-PK conflict) and bumps updatedAt", async () => {
    const first = await upsertBusinessFact(tenantId, "phone", "111 11 11 11");
    await new Promise((r) => setTimeout(r, 5));
    const second = await upsertBusinessFact(tenantId, "phone", "222 22 22 22");
    const facts = await getBusinessFacts(tenantId, ["phone"]);
    expect(facts.phone).toBe("222 22 22 22");
    expect(new Date(second.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(first.updatedAt).getTime(),
    );
  });

  it("normalizes delivery-fee numbers/strings to canonical money strings, stored verbatim", async () => {
    await upsertBusinessFact(tenantId, "delivery_zones", [
      { zone: "City Center", fee: 5, days: "1-2", aliases: ["center"] },
      { zone: "Suburbs", fee: "4.5", days: "2-3" },
      { zone: "Region", fee: "12.99", days: "3-5" },
    ]);
    const facts = await getBusinessFacts(tenantId, ["delivery_zones"]);
    const zones = facts.delivery_zones as Array<{ zone: string; fee: string }>;
    expect(zones.map((z) => z.fee)).toEqual(["5.00", "4.50", "12.99"]);
  });

  it("accepts a custom:* fact", async () => {
    const row = await upsertBusinessFact(
      tenantId,
      "custom:parking",
      "Free parking behind the store.",
    );
    expect(row.key).toBe("custom:parking");
    const facts = await getBusinessFacts(tenantId, ["custom:parking"]);
    expect(facts["custom:parking"]).toBe("Free parking behind the store.");
  });

  it("rejects malformed values and keys with a validation error (no write)", async () => {
    await expect(
      upsertBusinessFact(tenantId, "phone", "call-us-now"),
    ).rejects.toThrow();
    await expect(
      upsertBusinessFact(tenantId, "delivery_zones", [
        { zone: "X", fee: "not-money", days: "1" },
      ]),
    ).rejects.toThrow();
    await expect(
      upsertBusinessFact(tenantId, "payment_methods", "cash"),
    ).rejects.toThrow();
    await expect(
      upsertBusinessFact(tenantId, "totally_unknown_key", "x"),
    ).rejects.toThrow();
    await expect(
      upsertBusinessFact(tenantId, "custom:BAD KEY", "x"),
    ).rejects.toThrow();
  });

  it("lists all facts key-ordered", async () => {
    const list = await listBusinessFacts(tenantId);
    const keys = list.map((f) => f.key);
    expect(keys).toContain("address");
    expect(keys).toContain("delivery_zones");
    // ascending by key: plain-letter keys keep a stable, collation-independent order
    expect(keys.indexOf("address")).toBeLessThan(keys.indexOf("phone"));
    expect(keys.indexOf("delivery_zones")).toBeLessThan(keys.indexOf("phone"));
  });

  it("deletes a fact idempotently", async () => {
    await upsertBusinessFact(tenantId, "custom:temp", "gone soon");
    expect(await deleteBusinessFact(tenantId, "custom:temp")).toEqual({
      deleted: true,
    });
    expect(await deleteBusinessFact(tenantId, "custom:temp")).toEqual({
      deleted: false,
    });
    const facts = await getBusinessFacts(tenantId, ["custom:temp"]);
    expect(facts["custom:temp"]).toBeUndefined();
  });
});

describe("RLS isolation", () => {
  it("one tenant's facts never appear in another tenant's reads", async () => {
    await upsertBusinessFact(otherTenantId, "phone", "999 99 99 99");
    await upsertBusinessFact(otherTenantId, "address", "Somewhere Else");

    // tenantId's phone is unchanged; otherTenantId's address is invisible here.
    const mine = await getBusinessFacts(tenantId);
    expect(mine.phone).toBe("222 22 22 22");

    const theirs = await getBusinessFacts(otherTenantId, ["phone"]);
    expect(theirs.phone).toBe("999 99 99 99");

    const theirList = await listBusinessFacts(otherTenantId);
    expect(theirList.map((f) => f.key).sort()).toEqual(["address", "phone"]);
  });
});

describe("computeDelivery — deterministic, code-only zone resolution (§16.1)", () => {
  beforeAll(async () => {
    await upsertBusinessFact(tenantId, "delivery_zones", [
      { zone: "City Center", fee: 5, days: "1-2", aliases: ["center", "downtown"] },
      { zone: "Suburbs", fee: 10, days: "2-3" },
      { zone: "Old Town", fee: 7, days: "1-2", aliases: ["center"] },
    ]);
  });

  it("resolves an exact (normalized) zone-name match to its single fee", async () => {
    const r = await computeDelivery(tenantId, "  CITY   center ");
    expect(r).toEqual({
      status: "resolved",
      zone: "City Center",
      fee: "5.00",
      days: "1-2",
    });
  });

  it("resolves via a unique alias", async () => {
    const r = await computeDelivery(tenantId, "Downtown");
    expect(r).toEqual({
      status: "resolved",
      zone: "City Center",
      fee: "5.00",
      days: "1-2",
    });
  });

  it("reports ambiguous when a term matches two distinct zones", async () => {
    const r = await computeDelivery(tenantId, "center");
    expect(r.status).toBe("ambiguous");
    if (r.status === "ambiguous") {
      expect(r.candidates.sort()).toEqual(["City Center", "Old Town"]);
    }
  });

  it("reports unmatched (no_match) when nothing matches", async () => {
    const r = await computeDelivery(tenantId, "Antarctica");
    expect(r).toEqual({ status: "unmatched", reason: "no_match" });
  });

  it("reports unmatched (no_zones) when zones are empty", async () => {
    await upsertBusinessFact(tenantId, "delivery_zones", []);
    const r = await computeDelivery(tenantId, "City Center");
    expect(r).toEqual({ status: "unmatched", reason: "no_zones" });
  });

  it("reports unmatched (no_zones) when the fact is absent", async () => {
    // otherTenantId never set delivery_zones.
    const r = await computeDelivery(otherTenantId, "City Center");
    expect(r).toEqual({ status: "unmatched", reason: "no_zones" });
  });

  it("treats a blank destination as unmatched (no_match) without needing zones", async () => {
    const r = await computeDelivery(tenantId, "   ");
    expect(r).toEqual({ status: "unmatched", reason: "no_match" });
  });
});
