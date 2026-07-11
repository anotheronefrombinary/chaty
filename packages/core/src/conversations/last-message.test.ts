/**
 * conversations.last_message_at maintenance + the index-driven reads it powers
 * (SPEC §11.4/§14.7). DB-backed against the local Postgres with throwaway tenants
 * (cleaned via the tenants FK cascade).
 *
 * Regression targets (would FAIL on the pre-audit code):
 *  - the message-save path did NOT stamp last_message_at, so it stayed NULL after
 *    a message and the inbox list / idle sweep could never key on it;
 *  - the inbox list ordered on a per-conversation lateral aggregate and the sweep
 *    aggregated max(messages.created_at) per conversation — full scans. Both now
 *    ride conversations_tenant_last_msg_idx / conversations_idle_sweep_idx.
 */
import { closePools, conversations, endUsers, getAppDb, messages, tenants, withTenant } from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { saveChannelUserMessage } from "../channels/store";

const db = getAppDb();
let tenantId: string;

/** Insert a bare conversation (no messages yet ⇒ last_message_at NULL). */
async function newConversation(channel = "widget"): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ tenantId, channel, status: "ai" })
      .returning({ id: conversations.id });
    return c!.id;
  });
}

/** Read a conversation's last_message_at as epoch ms (or null). */
async function lastMsgMs(conversationId: string): Promise<number | null> {
  const { sql } = drizzleOperators();
  return withTenant(tenantId, async (tx) => {
    const res = await tx.execute<{ at: string | null }>(
      sql`select extract(epoch from last_message_at) * 1000 as at
            from conversations where id = ${conversationId} and tenant_id = ${tenantId}`,
    );
    const raw = (res.rows[0] as { at: string | number | null } | undefined)?.at;
    return raw == null ? null : Number(raw);
  });
}

/** Force a conversation's last_message_at to an absolute instant (test setup only). */
async function setLastMsg(conversationId: string, at: Date): Promise<void> {
  const { sql } = drizzleOperators();
  await withTenant(tenantId, (tx) =>
    tx.execute(
      sql`update conversations set last_message_at = ${at.toISOString()}::timestamptz
           where id = ${conversationId} and tenant_id = ${tenantId}`,
    ),
  );
}

beforeAll(async () => {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "LastMsg Test Shop",
      slug: `lastmsg-${suffix}`,
      publicKey: `pk_test_lastmsg_${suffix}`,
      settings: { currency: "USD" },
    })
    .returning({ id: tenants.id });
  tenantId = row!.id;
  // An end_user for FK completeness on the widget path (endUserId is nullable, so
  // conversations can also exist without one — used for the NULL-cursor case).
  await withTenant(tenantId, (tx) =>
    tx.insert(endUsers).values({ tenantId, anonId: `anon-${suffix}` }),
  );
});

afterAll(async () => {
  const { inArray } = drizzleOperators(db);
  await db.delete(tenants).where(inArray(tenants.id, [tenantId].filter(Boolean)));
  await closePools();
});

describe("last_message_at maintenance", () => {
  it("saveChannelUserMessage stamps last_message_at on a conversation that had none", async () => {
    const convId = await newConversation();
    expect(await lastMsgMs(convId)).toBeNull();

    const before = Date.now();
    await saveChannelUserMessage(tenantId, convId, "hello there");
    const after = Date.now();

    const stamped = await lastMsgMs(convId);
    expect(stamped).not.toBeNull();
    // Stamped to (transaction) now(): within a generous window of wall-clock now.
    expect(stamped!).toBeGreaterThanOrEqual(before - 5_000);
    expect(stamped!).toBeLessThanOrEqual(after + 5_000);

    // The message row's created_at equals the cursor (the cursor tracks max).
    const maxCreated = await withTenant(tenantId, async (tx) => {
      const { sql } = drizzleOperators();
      const r = await tx.execute<{ at: string }>(
        sql`select extract(epoch from max(created_at)) * 1000 as at
              from messages where conversation_id = ${convId} and tenant_id = ${tenantId}`,
      );
      return Number((r.rows[0] as { at: string }).at);
    });
    expect(Math.abs(stamped! - maxCreated)).toBeLessThan(1000);
  });

  it("is monotonic: a bump never moves the cursor backwards (greatest semantics)", async () => {
    const convId = await newConversation();
    const future = new Date(Date.now() + 60_000);
    await setLastMsg(convId, future);

    // A fresh message insert bumps with greatest(last_message_at, now()) — now()
    // is behind `future`, so the cursor must stay at `future`, not regress to now.
    await saveChannelUserMessage(tenantId, convId, "later message");
    const after = await lastMsgMs(convId);
    expect(after).not.toBeNull();
    expect(Math.abs(after! - future.getTime())).toBeLessThan(1000);
  });
});

describe("inbox list ordering rides conversations_tenant_last_msg_idx", () => {
  it("orders by last_message_at desc (message-less conversations sink to NULLS LAST) and the index can serve it", async () => {
    // Three conversations with known activity instants + one never-messaged.
    const older = await newConversation();
    const newer = await newConversation();
    const nullConv = await newConversation();
    await setLastMsg(older, new Date(Date.now() - 3 * 60_000));
    await setLastMsg(newer, new Date(Date.now() - 1 * 60_000));

    const { sql } = drizzleOperators();
    const ordered = await withTenant(tenantId, async (tx) => {
      const res = await tx.execute<{ id: string }>(sql`
        select c.id
          from conversations c
         where c.tenant_id = ${tenantId} and c.channel <> 'playground'
           and c.id in (${older}, ${newer}, ${nullConv})
         order by c.last_message_at desc nulls last`);
      return (res.rows as Array<{ id: string }>).map((r) => r.id);
    });
    // newer (−1m) before older (−3m); the never-messaged conversation is LAST.
    expect(ordered).toEqual([newer, older, nullConv]);

    // Bounded plan: with seq scans disabled the ORDER BY is served by the
    // (tenant_id, last_message_at DESC NULLS LAST) index — proving the query does
    // not require a full conversations scan + sort.
    const plan = await withTenant(tenantId, async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const res = await tx.execute<{ "QUERY PLAN": string }>(sql`
        explain select c.id
          from conversations c
         where c.tenant_id = ${tenantId} and c.channel <> 'playground'
         order by c.last_message_at desc nulls last
         limit 20`);
      return (res.rows as Array<Record<string, string>>)
        .map((r) => Object.values(r)[0])
        .join("\n");
    });
    expect(plan).toContain("conversations_tenant_last_msg_idx");
  });
});

describe("idle-analysis sweep predicate keys on last_message_at", () => {
  it("selects idle (older-than-cutoff) conversations and skips fresh ones", async () => {
    const idle = await newConversation();
    const fresh = await newConversation();
    await setLastMsg(idle, new Date(Date.now() - 20 * 60_000)); // 20m ago → idle
    await setLastMsg(fresh, new Date()); // now → not idle

    const { sql } = drizzleOperators();
    const found = await withTenant(tenantId, async (tx) => {
      const res = await tx.execute<{ id: string }>(sql`
        select c.id
          from conversations c
         where c.channel <> 'playground'
           and c.tenant_id = ${tenantId}
           and c.last_message_at <= now() - interval '10 minutes'
           and (c.analyzed_at is null or c.analyzed_at < c.last_message_at)`);
      return new Set((res.rows as Array<{ id: string }>).map((r) => r.id));
    });
    expect(found.has(idle)).toBe(true);
    expect(found.has(fresh)).toBe(false);
  });
});
