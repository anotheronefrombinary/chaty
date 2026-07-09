import { closePools, getAppDb } from "@chaty/db";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { fakeVector } from "./fake";
import { toVec } from "./vec";

describe("toVec — pgvector literal", () => {
  it("serializes to the pgvector text format [1,2,3]", () => {
    expect(toVec([1, 2, 3])).toBe("[1,2,3]");
    expect(toVec([1.5, -2.25, 0])).toBe("[1.5,-2.25,0]");
  });

  it("rejects empty and non-finite vectors", () => {
    expect(() => toVec([])).toThrow(TypeError);
    expect(() => toVec([1, Number.NaN])).toThrow(TypeError);
    expect(() => toVec([Number.POSITIVE_INFINITY])).toThrow(TypeError);
  });
});

describe("toVec — accepted by live pgvector", () => {
  // Format verification against the real extension (Postgres from CLAUDE.md):
  // constant SELECTs only, no tenant-owned tables touched, so no withTenant.
  afterAll(async () => {
    await closePools();
  });

  it("round-trips a small vector as a text param", async () => {
    const db = getAppDb();
    const result = await db.execute<{ t: string; d: number }>(
      sql`select ${toVec([1, 2.5, -3])}::vector(3)::text as t, vector_dims(${toVec([1, 2.5, -3])}::vector) as d`,
    );
    expect(result.rows[0]?.t).toBe("[1,2.5,-3]");
    expect(result.rows[0]?.d).toBe(3);
  });

  it("accepts JS scientific notation output (1e-7)", async () => {
    const db = getAppDb();
    const result = await db.execute<{ d: number }>(
      sql`select vector_dims(${toVec([1e-7, 2, 3])}::vector) as d`,
    );
    expect(result.rows[0]?.d).toBe(3);
  });

  it("accepts a full EMBEDDING_DIMS fake vector at the frozen column width", async () => {
    const db = getAppDb();
    const vec = fakeVector("pgvector round trip");
    const result = await db.execute<{ d: number }>(
      sql`select vector_dims(${toVec(vec)}::vector(1536)) as d`,
    );
    expect(result.rows[0]?.d).toBe(1536);
  });
});
