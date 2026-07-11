/**
 * §14.6 erasure × §16.6 flywheel — the FAQ-draft leg of "right to be forgotten"
 * must be tenant-safe.
 *
 * eraseEndUser (packages/core/src/pii/erase.ts, step 2) deletes the flywheel FAQ
 * drafts that echo the erased person. One of its two match paths keys on the
 * NORMALIZED QUESTION TEXT — `d.question in (select lower(trim(m.content)) …)` —
 * because question_display + examples of a cluster all normalize to that same
 * `question`, so matching on it removes every echo of the person. That text is
 * NOT globally unique: two unrelated tenants can (and here deliberately do) hold
 * a draft for the exact same normalized question. The isolation guarantee is
 * that the delete runs inside withTenant(A) — the RLS-forced faq_drafts policy
 * plus the explicit `d.tenant_id = A` predicate confine it to A — so a draft
 * that tenant B happens to share by text is NEVER touched by A's erasure.
 *
 * http-privacy.test.ts proves the end_user / order / conversation / message legs
 * of cross-tenant erasure; it seeds NO faq_drafts, so this text-collision path is
 * uncovered there. This file pins it at the core-service + RLS altitude (no HTTP
 * server — it runs even under CHATY_SKIP_HTTP=1), the same altitude rls.test.ts
 * exercises withTenant directly.
 *
 * REGRESSION VALUE: against a broken erase whose faq_drafts DELETE dropped the
 * tenant predicate / ran outside withTenant (or on a BYPASSRLS handle), the
 * shared-text assertion below would delete B's identical-question draft and fail.
 *
 * All fixtures are FRESH random-uuid rows seeded by chaty_admin against the two
 * globalSetup tenants; nothing here touches the shared seed (A's fresh end_user
 * has no orders and its own private conversation/message), and afterAll removes
 * every row it created so later files see a clean slate.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminPool, closeHelperPools } from "./helpers.js";
import { TENANT_A, TENANT_B } from "./fixtures.js";
import { closePools } from "@chaty/db";
import { eraseEndUser } from "@chaty/core";

const short = (): string => randomUUID().slice(0, 8);

/**
 * The byte-for-byte identical normalized question both tenants hold a draft for.
 * Also the lower(trim()) of tenant A's seeded user message — so it matches
 * erase.ts's question-text path. The collision is the whole point: if the delete
 * were not tenant-scoped, B's draft would go with A's. A per-run nonce keeps it
 * distinct from the shared fixtures.ts faq_drafts fixture (unique tenant_id,
 * question) that rls.test.ts seeds into the same database.
 */
const SHARED_QUESTION = `do you ship to the moon ${short()}`;

// Fresh, isolated ids (distinct from the shared globalSetup seed).
const A = {
  endUserId: randomUUID(),
  conversationId: randomUUID(),
  userMsgId: randomUUID(),
  // draft matched by the SHARED question text (collides with B by text)
  faqByText: randomUUID(),
  // draft matched by last_conversation_id deep-link (unique text)
  faqByConv: randomUUID(),
  faqByConvQuestion: `a-conv-echo-${short()}`,
  // draft that echoes NEITHER path — must survive (proves targeting, not "wipe all A")
  faqKeeper: randomUUID(),
  faqKeeperQuestion: `a-keeper-${short()}`,
};
const B = {
  endUserId: randomUUID(),
  conversationId: randomUUID(),
  // draft with the IDENTICAL SHARED_QUESTION text — the load-bearing survivor
  faqSameText: randomUUID(),
  // draft deep-linking B's OWN conversation — A's erasure must not reach it
  faqByOwnConv: randomUUID(),
  faqByOwnConvQuestion: `b-conv-echo-${short()}`,
};

async function seedFixtures(): Promise<void> {
  const client = await adminPool().connect();
  try {
    await client.query("begin");

    // Tenant A: an end_user with a private conversation + a user message whose
    // normalized content equals SHARED_QUESTION, plus three drafts.
    await client.query(
      `insert into end_users (id, tenant_id, anon_id, name)
       values ($1, $2, $3, 'Erase Subject A')`,
      [A.endUserId, TENANT_A.tenantId, `erase-faq-anon-a-${short()}`],
    );
    await client.query(
      `insert into conversations (id, tenant_id, end_user_id, channel, status)
       values ($1, $2, $3, 'widget', 'ai')`,
      [A.conversationId, TENANT_A.tenantId, A.endUserId],
    );
    // Mixed-case + padded so lower(trim(content)) === SHARED_QUESTION, exercising
    // erase.ts's exact normalization on the way to the question-text match.
    await client.query(
      `insert into messages (id, tenant_id, conversation_id, role, content)
       values ($1, $2, $3, 'user', $4)`,
      [A.userMsgId, TENANT_A.tenantId, A.conversationId, `  ${SHARED_QUESTION.toUpperCase()}  `],
    );
    await client.query(
      `insert into faq_drafts (id, tenant_id, question, question_display)
       values ($1, $2, $3, 'Do you ship to the Moon?')`,
      [A.faqByText, TENANT_A.tenantId, SHARED_QUESTION],
    );
    await client.query(
      `insert into faq_drafts (id, tenant_id, question, question_display, last_conversation_id)
       values ($1, $2, $3, $3, $4)`,
      [A.faqByConv, TENANT_A.tenantId, A.faqByConvQuestion, A.conversationId],
    );
    await client.query(
      `insert into faq_drafts (id, tenant_id, question, question_display)
       values ($1, $2, $3, $3)`,
      [A.faqKeeper, TENANT_A.tenantId, A.faqKeeperQuestion],
    );

    // Tenant B: an end_user + conversation, and two drafts that A's erasure must
    // leave alone — one sharing A's exact question TEXT, one deep-linking B's own
    // conversation.
    await client.query(
      `insert into end_users (id, tenant_id, anon_id, name)
       values ($1, $2, $3, 'Erase Subject B')`,
      [B.endUserId, TENANT_B.tenantId, `erase-faq-anon-b-${short()}`],
    );
    await client.query(
      `insert into conversations (id, tenant_id, end_user_id, channel, status)
       values ($1, $2, $3, 'widget', 'ai')`,
      [B.conversationId, TENANT_B.tenantId, B.endUserId],
    );
    await client.query(
      `insert into faq_drafts (id, tenant_id, question, question_display)
       values ($1, $2, $3, 'Do you ship to the Moon?')`,
      [B.faqSameText, TENANT_B.tenantId, SHARED_QUESTION],
    );
    await client.query(
      `insert into faq_drafts (id, tenant_id, question, question_display, last_conversation_id)
       values ($1, $2, $3, $3, $4)`,
      [B.faqByOwnConv, TENANT_B.tenantId, B.faqByOwnConvQuestion, B.conversationId],
    );

    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** chaty_admin (BYPASSRLS) existence probe by primary key. */
async function draftExists(id: string): Promise<boolean> {
  const res = await adminPool().query(`select 1 from faq_drafts where id = $1`, [id]);
  return (res.rowCount ?? 0) > 0;
}

/** How many of the given draft ids still exist (read cross-tenant as chaty_admin). */
async function survivingCount(ids: string[]): Promise<number> {
  const res = await adminPool().query<{ n: string }>(
    `select count(*)::int as n from faq_drafts where id = any($1::uuid[])`,
    [ids],
  );
  return Number(res.rows[0]?.n ?? -1);
}

beforeAll(async () => {
  await seedFixtures();
});

afterAll(async () => {
  // Remove everything this file created (erase already took A's end_user +
  // conversation + message + two drafts; the rest linger unless cleaned).
  const ids = [A.faqKeeper, B.faqSameText, B.faqByOwnConv];
  await adminPool().query(`delete from faq_drafts where id = any($1::uuid[])`, [ids]);
  await adminPool().query(`delete from conversations where id = $1`, [B.conversationId]);
  await adminPool().query(`delete from end_users where id = $1`, [B.endUserId]);
  await closePools(); // @chaty/db app pool used by eraseEndUser/withTenant
  await closeHelperPools();
});

describe("§14.6 erasure removes only the erased tenant's flywheel FAQ drafts", () => {
  it("seeds three A drafts and two B drafts, with A and B sharing one question verbatim", async () => {
    // Sanity floor: the fixtures are present before the erase touches anything,
    // and the shared-text drafts really are byte-identical across tenants.
    expect(await draftExists(A.faqByText)).toBe(true);
    expect(await draftExists(A.faqByConv)).toBe(true);
    expect(await draftExists(A.faqKeeper)).toBe(true);
    expect(await draftExists(B.faqSameText)).toBe(true);
    expect(await draftExists(B.faqByOwnConv)).toBe(true);

    const rows = await adminPool().query<{ question: string }>(
      `select question from faq_drafts where id = any($1::uuid[]) order by question`,
      [[A.faqByText, B.faqSameText]],
    );
    expect(rows.rows.map((r) => r.question)).toEqual([SHARED_QUESTION, SHARED_QUESTION]);
  });

  it("eraseEndUser(A) deletes exactly A's two echoing drafts (by text AND by deep-link)", async () => {
    const result = await eraseEndUser(TENANT_A.tenantId, A.endUserId);
    expect(result, "erase of an existing own-tenant end_user must not 404").not.toBeNull();
    // Both A drafts that echo the person go: the question-text match + the
    // last_conversation_id deep-link. The keeper does not echo → not counted.
    expect(result?.faqDraftsDeleted).toBe(2);

    expect(await draftExists(A.faqByText), "A's text-matched draft must be erased").toBe(false);
    expect(await draftExists(A.faqByConv), "A's deep-linked draft must be erased").toBe(false);
    expect(
      await draftExists(A.faqKeeper),
      "a non-echoing A draft must survive — erasure is targeted, not a tenant-wide wipe",
    ).toBe(true);
  });

  it("B's identically-worded draft is UNTOUCHED — the delete never crosses the tenant line", async () => {
    // The load-bearing assertion: B.faqSameText holds the exact normalized
    // question A's erased message matched on. It survives because the delete ran
    // inside withTenant(A) — RLS + the tenant predicate confine it to A.
    expect(
      await draftExists(B.faqSameText),
      "B's draft with the identical question text was deleted by A's erasure — cross-tenant leak",
    ).toBe(true);
    // B's own-conversation deep-linked draft is likewise out of A's reach.
    expect(await draftExists(B.faqByOwnConv)).toBe(true);
    // Belt: both of B's seeded drafts survive (scoped to this file's ids so it
    // is robust to whatever other suite files seed into the shared database).
    expect(await survivingCount([B.faqSameText, B.faqByOwnConv])).toBe(2);
  });
});
