/**
 * channel_connections lifecycle columns (migration 0020, SP1 Meta/WhatsApp
 * connect design §5) — expires_at (nullable per-endpoint token expiry) +
 * metadata (jsonb, default '{}', asset display name / waba_id / linked ig id /
 * subscribed_at). DB-backed: apply migrations to chaty_test FIRST (see the
 * migrate command below), then this suite asserts against the live
 * information_schema. No tenant GUC needed — this is DDL shape, not tenant
 * data (mirrors src/romanize.test.ts's pattern for the same reason).
 */
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { closePools, getAppDb } from "./index";

const db = getAppDb();

type ColumnRow = {
  data_type: string;
  is_nullable: "YES" | "NO";
  column_default: string | null;
};

async function columnInfo(column: string): Promise<ColumnRow | undefined> {
  const res = await db.execute<ColumnRow>(sql`
    SELECT data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_name = 'channel_connections' AND column_name = ${column}
  `);
  return res.rows[0];
}

afterAll(async () => {
  await closePools();
});

describe("channel_connections lifecycle columns (migration 0020)", () => {
  it("expires_at is a nullable timestamptz with no default", async () => {
    const col = await columnInfo("expires_at");
    expect(col).toBeDefined();
    expect(col!.data_type).toBe("timestamp with time zone");
    expect(col!.is_nullable).toBe("YES");
    expect(col!.column_default).toBeNull();
  });

  it("metadata is a NOT NULL jsonb column defaulting to '{}'", async () => {
    const col = await columnInfo("metadata");
    expect(col).toBeDefined();
    expect(col!.data_type).toBe("jsonb");
    expect(col!.is_nullable).toBe("NO");
    expect(col!.column_default).toBe("'{}'::jsonb");
  });
});
