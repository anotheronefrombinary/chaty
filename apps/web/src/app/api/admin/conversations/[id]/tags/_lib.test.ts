/**
 * Conversation "marking" API — DB-backed tests against the live `chaty` database
 * (RLS is a DB property, not mockable). Each test provisions its own throwaway
 * tenants (deleted afterward; FK cascade cleans children) and never touches seed
 * data. Proves the §11.4/§15.2 contract: the sidebar bundle (tags + notes +
 * orders), assign/unassign, and — the load-bearing part — tenant isolation:
 * tenant B cannot read or mark tenant A's conversation, and a tag from the wrong
 * tenant is rejected. A foreign id reads as a uniform not-found (§3 item 4).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "@chaty/core";
import {
  closePools,
  conversations,
  endUsers,
  getAppDb,
  orders,
  tenants,
  withTenant,
} from "@chaty/db";
import { createTag } from "../../../tags/_lib";
import { assignTag, getMarking, setNotes, unassignTag } from "./_lib";

const createdTenantIds: string[] = [];

async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `Marking Test ${suffix}`,
      slug: `marking-test-${suffix}`,
      publicKey: `pk_test_marking_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  if (!row) throw new Error("createTenant: no row");
  createdTenantIds.push(row.id);
  return row.id;
}

/** Seed an end_user + conversation for a tenant; return their ids. */
async function seedConversation(
  tenantId: string,
): Promise<{ conversationId: string; endUserId: string }> {
  return withTenant(tenantId, async (tx) => {
    const [eu] = await tx
      .insert(endUsers)
      .values({ tenantId, anonId: `marking-${crypto.randomUUID().slice(0, 8)}` })
      .returning({ id: endUsers.id });
    if (!eu) throw new Error("seedConversation: no end_user");
    const [conv] = await tx
      .insert(conversations)
      .values({ tenantId, endUserId: eu.id, channel: "widget", status: "ai" })
      .returning({ id: conversations.id });
    if (!conv) throw new Error("seedConversation: no conversation");
    return { conversationId: conv.id, endUserId: eu.id };
  });
}

async function seedOrder(tenantId: string, endUserId: string): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.insert(orders).values({
      tenantId,
      endUserId,
      status: "new",
      items: [{ variant_id: null, name: "Line", option_values: {}, qty: 2, unit_price: "5.00" }],
      total: "10.00",
      currency: "USD",
    });
  });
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

describe("conversation marking", () => {
  it("returns an empty bundle for a fresh conversation", async () => {
    const tid = await createTenant();
    const { conversationId } = await seedConversation(tid);
    const m = await getMarking(tid, conversationId);
    expect(m).not.toBeNull();
    expect(m!.conversation).toEqual([]);
    expect(m!.customer).toEqual([]);
    expect(m!.hasCustomer).toBe(true);
    expect(m!.orders).toEqual([]);
    expect(typeof m!.notesAvailable).toBe("boolean");
  });

  it("assigns and unassigns a conversation tag", async () => {
    const tid = await createTenant();
    const { conversationId } = await seedConversation(tid);
    const tag = await createTag(tid, { name: "Interested" });

    expect(await assignTag(tid, conversationId, { target: "conversation", tagId: tag.id })).toBe("ok");
    let m = await getMarking(tid, conversationId);
    expect(m!.conversation.map((t) => t.id)).toContain(tag.id);
    expect(m!.customer).toEqual([]);

    // Idempotent re-assign.
    expect(await assignTag(tid, conversationId, { target: "conversation", tagId: tag.id })).toBe("ok");
    m = await getMarking(tid, conversationId);
    expect(m!.conversation).toHaveLength(1);

    expect(await unassignTag(tid, conversationId, "conversation", tag.id)).toBe("ok");
    m = await getMarking(tid, conversationId);
    expect(m!.conversation).toEqual([]);
  });

  it("assigns a customer (end_user) tag independently of the conversation", async () => {
    const tid = await createTenant();
    const { conversationId } = await seedConversation(tid);
    const tag = await createTag(tid, { name: "VIP-ish" });

    expect(await assignTag(tid, conversationId, { target: "customer", tagId: tag.id })).toBe("ok");
    const m = await getMarking(tid, conversationId);
    expect(m!.customer!.map((t) => t.id)).toContain(tag.id);
    expect(m!.conversation).toEqual([]); // conversation side untouched
  });

  it("surfaces the customer's recent orders in the bundle", async () => {
    const tid = await createTenant();
    const { conversationId, endUserId } = await seedConversation(tid);
    await seedOrder(tid, endUserId);
    const m = await getMarking(tid, conversationId);
    expect(m!.orders).toHaveLength(1);
    expect(m!.orders[0]!.total).toBe("10.00");
    expect(m!.orders[0]!.currency).toBe("USD");
    expect(m!.orders[0]!.itemCount).toBe(1);
  });

  it("saves notes when the column exists, and stays consistent when it does not", async () => {
    const tid = await createTenant();
    const { conversationId } = await seedConversation(tid);
    const result = await setNotes(tid, conversationId, "Prefers pickup, called twice.");
    expect(result).not.toBeNull();
    expect(result!.hasCustomer).toBe(true);
    const m = await getMarking(tid, conversationId);
    if (result!.available) {
      expect(m!.notesAvailable).toBe(true);
      expect(m!.notes).toBe("Prefers pickup, called twice.");
    } else {
      // No end_users.notes column yet (see _lib header) — degrades cleanly.
      expect(m!.notesAvailable).toBe(false);
      expect(m!.notes).toBeNull();
    }
  });

  it("isolates conversations per tenant — B cannot read A's thread", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const { conversationId } = await seedConversation(a);
    expect(await getMarking(b, conversationId)).toBeNull();
  });

  it("rejects marking A's conversation from tenant B (conv_not_found)", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const { conversationId } = await seedConversation(a);
    const tagB = await createTag(b, { name: "B-tag" });
    // B's session, A's conversation id → the conversation is invisible.
    expect(await assignTag(b, conversationId, { target: "conversation", tagId: tagB.id })).toBe(
      "conv_not_found",
    );
  });

  it("rejects a foreign tag on your own conversation (tag_not_found)", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const { conversationId } = await seedConversation(a);
    const tagB = await createTag(b, { name: "Other-tenant-tag" });
    // A's own conversation, but the tag belongs to B → invisible → rejected.
    expect(await assignTag(a, conversationId, { target: "conversation", tagId: tagB.id })).toBe(
      "tag_not_found",
    );
  });
});
