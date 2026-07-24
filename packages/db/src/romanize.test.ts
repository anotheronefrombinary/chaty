/**
 * chaty_romanize / chaty_search_tsquery (migration 0019) — Georgian→latin
 * transliteration so a Georgian-script product name matches a customer typing
 * the romanized latin. DB-backed: apply migrations to chaty_test FIRST (see the
 * migrate command in the plan), then this suite asserts against the live
 * functions. Pure functions → no tenant GUC / withTenant needed.
 */
import { sql, type SQL } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb } from "./index";

const db = getAppDb();

async function scalar<T>(expr: SQL): Promise<T> {
  const res = await db.execute<{ v: T }>(sql`SELECT ${expr} AS v`);
  return res.rows[0]!.v;
}

afterAll(async () => {
  await closePools();
});

describe("chaty_romanize", () => {
  it("romanizes the Georgian for 'dildo' to the latin a customer types", async () => {
    expect(await scalar<string>(sql`chaty_romanize('დილდო')`)).toBe("dildo");
  });

  it("romanizes the Georgian for 'qava' (coffee) to 'qava'", async () => {
    expect(await scalar<string>(sql`chaty_romanize('ყავა')`)).toBe("qava");
  });

  it("passes latin input through, lowercased (no Georgian letters touched)", async () => {
    expect(await scalar<string>(sql`chaty_romanize('Coffee')`)).toBe("coffee");
  });

  it("coalesces NULL to the empty string", async () => {
    expect(await scalar<string>(sql`chaty_romanize(NULL)`)).toBe("");
  });
});

describe("chaty_search_tsquery ⋈ chaty_romanize", () => {
  it("a latin query matches the romanized Georgian tsvector", async () => {
    const match = await scalar<boolean>(
      sql`to_tsvector('simple', chaty_romanize('დილდო')) @@ chaty_search_tsquery('dildo')`,
    );
    expect(match).toBe(true);
  });
});
