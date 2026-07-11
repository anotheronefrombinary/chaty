/**
 * DB-backed data-protection tests (SPEC §14.6). Throwaway tenants in the dev
 * `chaty` DB (DATABASE_URL, RLS-bound chaty_app), cleaned up via the tenants FK
 * cascade. Per-tenant scoped: the retention tests call sweepTenantRetention (one
 * tenant) — NEVER the GLOBAL runRetentionSweep, which would delete other
 * tenants' aged data in the shared dev DB (the same discipline the subscriptions
 * suite uses for grantAllowancesDue). runRetentionSweep's wiring is proven in the
 * worker retention.test.ts.
 *
 * Covers: erasure scrubs orders' PII + cascades (order survives, PII gone),
 * export completeness, retention deletes past-window + keeps recent, orphan
 * end_user sweep with its age guard, and cross-tenant isolation (foreign id →
 * null → the route's uniform 404).
 */
import {
  closePools,
  conversationTags,
  conversations,
  endUserTags,
  endUsers,
  faqDrafts,
  getAppDb,
  handoffs,
  messages,
  orders,
  tags,
  tenants,
  withTenant,
} from "@chaty/db";
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { drizzleOperators } from "../products/operators";
import { eraseEndUser } from "./erase";
import { exportEndUser } from "./export";
import { resolveRetentionDays, sweepTenantRetention } from "./retention";

const db = getAppDb();
const { sql } = drizzleOperators();
const createdTenantIds: string[] = [];

const DAY = 86_400_000;

async function makeTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "PII Test",
      slug: `pii-${suffix}`,
      publicKey: `pk_test_pii_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

interface SeededPerson {
  endUserId: string;
  conversationId: string;
  orderId: string;
  tagId: string;
}

/** Seed a full person: profile + 1 conversation (2 messages, 1 handoff) + 1
 *  order carrying PII + a shared tag on both the profile and the conversation.
 *  `createdAt` (when given) is stamped on the end_user, conversation and order so
 *  the retention window can be exercised. */
async function seedPerson(
  tenantId: string,
  createdAt?: Date,
): Promise<SeededPerson> {
  return withTenant(tenantId, async (tx) => {
    const anon = randomUUID();
    const ts = createdAt ? { createdAt } : {};
    const [eu] = await tx
      .insert(endUsers)
      .values({
        tenantId,
        anonId: anon,
        email: "jane@example.com",
        name: "Jane Doe",
        notes: "VIP customer",
        memorySummary: "prefers blue widgets",
        ...ts,
      })
      .returning({ id: endUsers.id });
    const [conv] = await tx
      .insert(conversations)
      .values({ tenantId, endUserId: eu!.id, channel: "widget", status: "ai", ...ts })
      .returning({ id: conversations.id });
    await tx.insert(messages).values([
      { tenantId, conversationId: conv!.id, role: "user", content: "Hi, I'm jane@example.com" },
      { tenantId, conversationId: conv!.id, role: "assistant", content: "Hello Jane!" },
    ]);
    await tx.insert(handoffs).values({
      tenantId,
      conversationId: conv!.id,
      reason: "wants a human",
      contactEmail: "jane@example.com",
      contactPhone: "+995555123456",
    });
    const [order] = await tx
      .insert(orders)
      .values({
        tenantId,
        conversationId: conv!.id,
        endUserId: eu!.id,
        status: "confirmed",
        items: [
          { variant_id: null, name: "Blue Widget", option_values: {}, qty: 2, unit_price: "10.00" },
        ],
        total: "20.00",
        currency: "usd",
        customerName: "Jane Doe",
        phone: "+995555123456",
        email: "jane@example.com",
        address: "1 Rustaveli Ave, Tbilisi",
        comment: "leave at the door",
        source: "agent",
        ...ts,
      })
      .returning({ id: orders.id });
    const [tag] = await tx
      .insert(tags)
      .values({ tenantId, name: `vip-${anon.slice(0, 8)}`, kind: "vip", color: "#ffcc00" })
      .returning({ id: tags.id });
    await tx.insert(endUserTags).values({ tenantId, endUserId: eu!.id, tagId: tag!.id });
    await tx.insert(conversationTags).values({ tenantId, conversationId: conv!.id, tagId: tag!.id });
    return { endUserId: eu!.id, conversationId: conv!.id, orderId: order!.id, tagId: tag!.id };
  });
}

/** Seed a bare orphan end_user (no conversation/order) with a chosen created_at. */
async function seedOrphan(tenantId: string, createdAt?: Date): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [eu] = await tx
      .insert(endUsers)
      .values({
        tenantId,
        anonId: randomUUID(),
        name: "Orphan",
        ...(createdAt ? { createdAt } : {}),
      })
      .returning({ id: endUsers.id });
    return eu!.id;
  });
}

/** Count helper — reads inside the tenant's RLS context. */
async function count(tenantId: string, query: ReturnType<typeof sql>): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const r = await tx.execute(query);
    return Number((r.rows[0] as { n: number | string } | undefined)?.n ?? 0);
  });
}

interface OrderSnapshot {
  customer_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  comment: string | null;
  total: string;
  currency: string;
  items: unknown;
  end_user_id: string | null;
  conversation_id: string | null;
}

async function readOrder(tenantId: string, orderId: string): Promise<OrderSnapshot | undefined> {
  return withTenant(tenantId, async (tx) => {
    const r = await tx.execute(sql`
      select customer_name, phone, email, address, comment, total, currency, items,
             end_user_id, conversation_id
        from orders where id = ${orderId} and tenant_id = ${tenantId}`);
    return r.rows[0] as OrderSnapshot | undefined;
  });
}

afterAll(async () => {
  if (createdTenantIds.length > 0) {
    const { inArray } = drizzleOperators();
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  await closePools();
});

describe("resolveRetentionDays (§14.6)", () => {
  it("defaults to 365 for missing/invalid, honours a valid override", () => {
    expect(resolveRetentionDays({})).toBe(365);
    expect(resolveRetentionDays(null)).toBe(365);
    expect(resolveRetentionDays({ retention_days: 30 })).toBe(30);
    expect(resolveRetentionDays({ retention_days: "90" })).toBe(90);
    expect(resolveRetentionDays({ retention_days: 0 })).toBe(365); // never erase everything
    expect(resolveRetentionDays({ retention_days: -5 })).toBe(365);
    expect(resolveRetentionDays({ retention_days: 1.5 })).toBe(365); // not an int
    expect(resolveRetentionDays({ retention_days: 40_000 })).toBe(365); // over the band
  });
});

describe("eraseEndUser (§14.6 erasure)", () => {
  it("scrubs the order PII first, then cascades — order survives with totals kept", async () => {
    const tenantId = await makeTenant();
    const person = await seedPerson(tenantId);

    const result = await eraseEndUser(tenantId, person.endUserId);
    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      endUserId: person.endUserId,
      ordersScrubbed: 1,
      conversationsDeleted: 1,
      messagesDeleted: 2,
      handoffsDeleted: 1,
    });

    // The person and every personal child row are gone.
    expect(await count(tenantId, sql`select count(*)::int as n from end_users where id = ${person.endUserId}`)).toBe(0);
    expect(await count(tenantId, sql`select count(*)::int as n from conversations where id = ${person.conversationId}`)).toBe(0);
    expect(await count(tenantId, sql`select count(*)::int as n from messages where conversation_id = ${person.conversationId}`)).toBe(0);
    expect(await count(tenantId, sql`select count(*)::int as n from handoffs where conversation_id = ${person.conversationId}`)).toBe(0);
    // end_user_tags cascade with the profile; the tag itself is tenant data, kept.
    expect(await count(tenantId, sql`select count(*)::int as n from end_user_tags where end_user_id = ${person.endUserId}`)).toBe(0);
    expect(await count(tenantId, sql`select count(*)::int as n from tags where id = ${person.tagId}`)).toBe(1);

    // The order SURVIVES for accounting: totals/currency/items intact, PII gone,
    // FK links nulled by the cascade.
    const order = await readOrder(tenantId, person.orderId);
    expect(order).toBeDefined();
    expect(order!.total).toBe("20.00");
    expect(order!.currency).toBe("usd");
    expect(order!.items).not.toBeNull();
    expect(order!.customer_name).toBeNull();
    expect(order!.phone).toBeNull();
    expect(order!.email).toBeNull();
    expect(order!.address).toBeNull();
    expect(order!.comment).toBeNull();
    expect(order!.end_user_id).toBeNull();
    expect(order!.conversation_id).toBeNull();
  });

  it("cross-tenant erasure is a no-op 404 (foreign id → null, victim untouched)", async () => {
    const tenantA = await makeTenant();
    const tenantB = await makeTenant();
    const person = await seedPerson(tenantA);

    // Tenant B cannot see or erase tenant A's person.
    expect(await eraseEndUser(tenantB, person.endUserId)).toBeNull();

    // Tenant A's data is fully intact — nothing was scrubbed or deleted.
    expect(await count(tenantA, sql`select count(*)::int as n from end_users where id = ${person.endUserId}`)).toBe(1);
    const order = await readOrder(tenantA, person.orderId);
    expect(order!.customer_name).toBe("Jane Doe");
    expect(order!.email).toBe("jane@example.com");
  });

  it("returns null for an unknown id in the caller's own tenant", async () => {
    const tenantId = await makeTenant();
    expect(await eraseEndUser(tenantId, randomUUID())).toBeNull();
  });

  it("removes §16.6 flywheel FAQ drafts that echo the erased person's messages", async () => {
    const tenantId = await makeTenant();
    // seedPerson leaves a user message "Hi, I'm jane@example.com" on the conv.
    const person = await seedPerson(tenantId);

    await withTenant(tenantId, async (tx) => {
      // A draft the flywheel clustered from THIS person: its verbatim question
      // text carries the customer's email (the leak). Deep-linked to their conv.
      await tx.insert(faqDrafts).values({
        tenantId,
        question: "hi, i'm jane@example.com", // lower(trim) of the user message
        questionDisplay: "Hi, I'm jane@example.com",
        examples: ["Hi, I'm jane@example.com"],
        askCount: 1,
        lastConversationId: person.conversationId,
        lastAskedAt: new Date(),
      });
      // An UNRELATED draft from other customers — must survive the erasure.
      await tx.insert(faqDrafts).values({
        tenantId,
        question: "do you ship to tbilisi?",
        questionDisplay: "Do you ship to Tbilisi?",
        examples: ["Do you ship to Tbilisi?"],
        askCount: 3,
        lastConversationId: null,
        lastAskedAt: new Date(),
      });
    });

    const result = await eraseEndUser(tenantId, person.endUserId);
    expect(result).not.toBeNull();
    expect(result!.faqDraftsDeleted).toBe(1);

    // The person's echoed draft is gone; NO faq_drafts row still holds their PII.
    expect(
      await count(
        tenantId,
        sql`select count(*)::int as n from faq_drafts
             where question_display ilike '%jane@example.com%'
                or examples::text ilike '%jane@example.com%'
                or question ilike '%jane@example.com%'`,
      ),
    ).toBe(0);
    // The unrelated draft from other customers is untouched.
    expect(
      await count(
        tenantId,
        sql`select count(*)::int as n from faq_drafts where question = 'do you ship to tbilisi?'`,
      ),
    ).toBe(1);
  });
});

describe("exportEndUser (§14.6 access request)", () => {
  it("returns a complete copy of the person's data", async () => {
    const tenantId = await makeTenant();
    const person = await seedPerson(tenantId);

    const data = await exportEndUser(tenantId, person.endUserId);
    expect(data).not.toBeNull();
    expect(data!.tenantId).toBe(tenantId);
    expect(data!.endUser).toMatchObject({
      id: person.endUserId,
      email: "jane@example.com",
      name: "Jane Doe",
      notes: "VIP customer",
      memorySummary: "prefers blue widgets",
    });

    // profile tags
    expect(data!.tags.map((t) => t.id)).toContain(person.tagId);

    // one conversation with its messages, handoff and tag nested in
    expect(data!.conversations).toHaveLength(1);
    const conv = data!.conversations[0]!;
    expect(conv.id).toBe(person.conversationId);
    expect(conv.messages).toHaveLength(2);
    expect(conv.messages.map((m) => m.content)).toContain("Hello Jane!");
    expect(conv.handoffs).toHaveLength(1);
    expect(conv.handoffs[0]!.contactPhone).toBe("+995555123456");
    expect(conv.tags.map((t) => t.id)).toContain(person.tagId);

    // the order, with its PII still present in the export (it is the subject's data)
    expect(data!.orders).toHaveLength(1);
    const order = data!.orders[0]!;
    expect(order.id).toBe(person.orderId);
    expect(order.total).toBe("20.00");
    expect(order.customer.name).toBe("Jane Doe");
    expect(order.customer.address).toBe("1 Rustaveli Ave, Tbilisi");
    expect(typeof data!.exportedAt).toBe("string");
  });

  it("cross-tenant export returns null (foreign id → the route's 404)", async () => {
    const tenantA = await makeTenant();
    const tenantB = await makeTenant();
    const person = await seedPerson(tenantA);
    expect(await exportEndUser(tenantB, person.endUserId)).toBeNull();
  });
});

describe("sweepTenantRetention (§14.6 nightly retention)", () => {
  it("deletes past-window data, scrubs old orders, keeps recent, sweeps orphans by age", async () => {
    const tenantId = await makeTenant();
    const now = new Date();
    const old = new Date(now.getTime() - 400 * DAY); // beyond the 365-day window
    const oldPerson = await seedPerson(tenantId, old);
    const recentPerson = await seedPerson(tenantId); // created_at = now
    const oldOrphan = await seedOrphan(tenantId, old);
    const recentOrphan = await seedOrphan(tenantId); // no conversation, but new

    const result = await sweepTenantRetention(tenantId, 365, now);
    // 1 old order scrubbed, 1 old conversation deleted, 2 old end_users swept
    // (the old person, now conversation-less, + the old orphan).
    expect(result.retentionDays).toBe(365);
    expect(result.ordersScrubbed).toBe(1);
    expect(result.conversationsDeleted).toBe(1);
    expect(result.endUsersDeleted).toBe(2);

    // OLD person: conversation + messages gone, order scrubbed but kept, profile swept.
    expect(await count(tenantId, sql`select count(*)::int as n from conversations where id = ${oldPerson.conversationId}`)).toBe(0);
    expect(await count(tenantId, sql`select count(*)::int as n from end_users where id = ${oldPerson.endUserId}`)).toBe(0);
    const oldOrder = await readOrder(tenantId, oldPerson.orderId);
    expect(oldOrder).toBeDefined(); // survives (set null), PII gone, total kept
    expect(oldOrder!.customer_name).toBeNull();
    expect(oldOrder!.email).toBeNull();
    expect(oldOrder!.total).toBe("20.00");

    // OLD orphan swept; RECENT orphan protected by the age guard.
    expect(await count(tenantId, sql`select count(*)::int as n from end_users where id = ${oldOrphan}`)).toBe(0);
    expect(await count(tenantId, sql`select count(*)::int as n from end_users where id = ${recentOrphan}`)).toBe(1);

    // RECENT person fully intact — conversation kept, order PII untouched, profile kept.
    expect(await count(tenantId, sql`select count(*)::int as n from conversations where id = ${recentPerson.conversationId}`)).toBe(1);
    expect(await count(tenantId, sql`select count(*)::int as n from end_users where id = ${recentPerson.endUserId}`)).toBe(1);
    const recentOrder = await readOrder(tenantId, recentPerson.orderId);
    expect(recentOrder!.customer_name).toBe("Jane Doe");
    expect(recentOrder!.email).toBe("jane@example.com");
  });

  it("is idempotent — a second run in the same window touches nothing", async () => {
    const tenantId = await makeTenant();
    const now = new Date();
    const old = new Date(now.getTime() - 400 * DAY);
    await seedPerson(tenantId, old);

    const first = await sweepTenantRetention(tenantId, 365, now);
    expect(first.conversationsDeleted).toBe(1);
    expect(first.ordersScrubbed).toBe(1);

    const second = await sweepTenantRetention(tenantId, 365, now);
    expect(second.conversationsDeleted).toBe(0);
    expect(second.ordersScrubbed).toBe(0);
    expect(second.endUsersDeleted).toBe(0);
  });

  it("deletes §16.6 FAQ drafts whose last occurrence aged out, keeps recent ones", async () => {
    const tenantId = await makeTenant();
    const now = new Date();
    const old = new Date(now.getTime() - 400 * DAY); // beyond the 365-day window

    await withTenant(tenantId, async (tx) => {
      // OLD draft: last occurrence predates the window; its verbatim text (a
      // phone number a customer typed) must not outlive the retention promise.
      await tx.insert(faqDrafts).values({
        tenantId,
        question: "old gap with pii",
        questionDisplay: "Old gap, call +995555123456",
        examples: ["Old gap, call +995555123456"],
        askCount: 2,
        lastAskedAt: old,
        createdAt: old,
      });
      // RECENT draft: still asked within the window → kept.
      await tx.insert(faqDrafts).values({
        tenantId,
        question: "recent gap",
        questionDisplay: "Recent gap",
        examples: ["Recent gap"],
        askCount: 1,
        lastAskedAt: now,
        createdAt: now,
      });
    });

    const result = await sweepTenantRetention(tenantId, 365, now);
    expect(result.faqDraftsDeleted).toBe(1);

    expect(
      await count(
        tenantId,
        sql`select count(*)::int as n from faq_drafts where question = 'old gap with pii'`,
      ),
    ).toBe(0);
    expect(
      await count(
        tenantId,
        sql`select count(*)::int as n from faq_drafts where question = 'recent gap'`,
      ),
    ).toBe(1);

    // Idempotent: a second run in the same window re-selects zero drafts.
    const again = await sweepTenantRetention(tenantId, 365, now);
    expect(again.faqDraftsDeleted).toBe(0);
  });
});
