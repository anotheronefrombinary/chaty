/**
 * Structural + behavioral regression guard for the hardening migration 0011
 * (conversations.last_message_at cursor + the reply_traces grounding-trace
 * store). The RLS matrix (rls.test.ts) + the coverage guard already prove
 * reply_traces is tenant-isolated; THIS file pins the parts that are NOT
 * isolation — the denormalized cursor column, the four new indexes and their
 * exact shapes (so the perf agent's index-driven inbox/idle-sweep queries keep
 * their access paths), the ON DELETE CASCADE that lets retention wipe a trace
 * with its message, and the one-shot backfill's correctness.
 *
 * Every assertion here fails against the pre-0011 schema, which is the point.
 * All mutating checks run in a rolled-back transaction so they never disturb the
 * globalSetup seed the rest of the suite shares.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A } from "./fixtures.js";

const pool = adminPool();

afterAll(async () => {
  await closeHelperPools();
});

async function indexdef(name: string): Promise<string> {
  const res = await pool.query<{ indexdef: string }>(
    `select indexdef from pg_indexes where schemaname = 'public' and indexname = $1`,
    [name],
  );
  const row = res.rows[0];
  if (res.rows.length !== 1 || !row) {
    throw new Error(`expected exactly one index named ${name}, found ${res.rows.length}`);
  }
  return row.indexdef;
}

describe("migration 0011 — last_message_at cursor + reply_traces trace store", () => {
  it("conversations.last_message_at is a NULLABLE timestamptz (metadata-only, online-safe add)", async () => {
    const res = await pool.query<{ data_type: string; is_nullable: string; column_default: string | null }>(
      `select data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'public' and table_name = 'conversations'
          and column_name = 'last_message_at'`,
    );
    const col = res.rows[0];
    expect(col, "conversations.last_message_at column is missing").toBeDefined();
    expect(col?.is_nullable).toBe("YES");
    expect(col?.data_type).toBe("timestamp with time zone");
    // No default → the ADD COLUMN is a metadata-only change (no table rewrite).
    expect(col?.column_default ?? null).toBeNull();
  });

  it("the inbox list index is (tenant_id, last_message_at DESC NULLS LAST) and full (not partial)", async () => {
    const def = await indexdef("conversations_tenant_last_msg_idx");
    expect(def).toMatch(/USING btree \(tenant_id, last_message_at DESC NULLS LAST\)/);
    // Serves `where tenant_id = $ order by last_message_at desc` for the whole
    // inbox — a partial predicate here would silently drop rows from the list.
    expect(def).not.toMatch(/WHERE/);
  });

  it("the retention/FK index covers conversations(end_user_id)", async () => {
    const def = await indexdef("conversations_end_user_idx");
    expect(def).toMatch(/USING btree \(end_user_id\)/);
  });

  it("the idle-analysis sweep index is PARTIAL on channel <> 'playground'", async () => {
    const def = await indexdef("conversations_idle_sweep_idx");
    expect(def).toMatch(/USING btree \(last_message_at\)/);
    expect(def).toMatch(/WHERE \(channel <> 'playground'::text\)/);
  });

  it("reply_traces enforces one trace per message (UNIQUE message_id)", async () => {
    const def = await indexdef("reply_traces_message_idx");
    expect(def).toMatch(/CREATE UNIQUE INDEX/);
    expect(def).toMatch(/USING btree \(message_id\)/);
  });

  it("a reply_traces row cascades away when its message is deleted (§14.6 retention hygiene)", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const convId = randomUUID();
      const msgId = randomUUID();
      const traceId = randomUUID();
      await client.query(`insert into conversations (id, tenant_id) values ($1, $2)`, [
        convId,
        TENANT_A.tenantId,
      ]);
      await client.query(
        `insert into messages (id, tenant_id, conversation_id, role, content)
         values ($1, $2, $3, 'assistant', 'hi')`,
        [msgId, TENANT_A.tenantId, convId],
      );
      await client.query(
        `insert into reply_traces (id, tenant_id, message_id, model)
         values ($1, $2, $3, '{}'::jsonb)`,
        [traceId, TENANT_A.tenantId, msgId],
      );
      expect((await client.query(`select 1 from reply_traces where id = $1`, [traceId])).rowCount).toBe(1);

      await client.query(`delete from messages where id = $1`, [msgId]);
      expect(
        (await client.query(`select 1 from reply_traces where id = $1`, [traceId])).rowCount,
        "trace must cascade-delete with its message so retention/erasure leaves no orphan",
      ).toBe(0);
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });

  it("the one-shot backfill sets last_message_at = max(messages.created_at), and leaves message-less conversations NULL", async () => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const withMsgs = randomUUID();
      const empty = randomUUID();
      const older = "2026-02-01T10:00:00.000Z";
      const newest = "2026-02-01T12:30:00.000Z";
      await client.query(`insert into conversations (id, tenant_id) values ($1, $2), ($3, $2)`, [
        withMsgs,
        TENANT_A.tenantId,
        empty,
      ]);
      await client.query(
        `insert into messages (id, tenant_id, conversation_id, role, content, created_at)
         values (gen_random_uuid(), $1, $2, 'user', 'a', $3),
                (gen_random_uuid(), $1, $2, 'assistant', 'b', $4)`,
        [TENANT_A.tenantId, withMsgs, older, newest],
      );

      // The EXACT backfill statement migration 0011 runs.
      await client.query(`
        UPDATE "conversations" c
           SET "last_message_at" = m.max_created
          FROM (
            SELECT "conversation_id", max("created_at") AS max_created
              FROM "messages"
             GROUP BY "conversation_id"
          ) m
         WHERE m."conversation_id" = c."id"`);

      const filled = await client.query<{ last_message_at: Date | null }>(
        `select last_message_at from conversations where id = $1`,
        [withMsgs],
      );
      const nulled = await client.query<{ last_message_at: Date | null }>(
        `select last_message_at from conversations where id = $1`,
        [empty],
      );
      const filledAt = filled.rows[0]?.last_message_at ?? null;
      expect(filledAt, "backfill did not populate a message-bearing conversation").not.toBeNull();
      expect(new Date(filledAt as Date).toISOString()).toBe(new Date(newest).toISOString());
      expect(
        nulled.rows[0]?.last_message_at ?? null,
        "a conversation with no messages must stay NULL — that is what a fresh conversation looks like",
      ).toBeNull();
    } finally {
      await client.query("rollback").catch(() => {});
      client.release();
    }
  });
});
