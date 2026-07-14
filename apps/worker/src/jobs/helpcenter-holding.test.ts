/**
 * helpcenter_holding sweep tests (SPEC §11.1/§11.4).
 *
 * Two layers:
 *  - WIRING (DB-free): the cron constant, the payload schema, the queue's
 *    retry/concurrency/singleton config, and env-driven holding-delay parsing.
 *  - BEHAVIOUR (DB-backed, chaty_test): seed telegram_help_requests at various
 *    ages/statuses in a throwaway tenant, run the sweep with a fake bot + fake
 *    customer resolver (the CROSS-TENANT discovery + markHoldingSent are REAL),
 *    and assert only the past-delay, still-pending, not-yet-nudged requests get
 *    ONE send + a holding_sent_at stamp — and that a second sweep sends nothing.
 *
 * The bot/customer resolvers are injected and scoped to THIS test's tenant, so
 * any residual rows from other tenants resolve bot=null → skipped, keeping the
 * assertions hermetic against DB residue. Run with the box test env
 * (DATABASE_URL → chaty_test, fake/mock providers).
 */
import { randomUUID } from "node:crypto";
import {
  closePools,
  conversations,
  dangerouslyCrossTenantDb,
  getAppDb,
  telegramHelpRequests,
  tenants,
  withTenant,
} from "@chaty/db";
import type { TelegramBotClient } from "@chaty/core";
import { afterAll, describe, expect, it } from "vitest";
import { DEAD_LETTER_QUEUE, QUEUES, helpcenterHoldingPayloadSchema } from "./types.js";
import {
  HELPCENTER_HOLDING_CRON,
  HELPCENTER_HOLDING_DEFAULT_MIN,
  HELPCENTER_HOLDING_MESSAGE,
  helpcenterHoldingQueue,
  holdingDelayMinutes,
  runHelpcenterHoldingSweep,
} from "./helpcenter-holding.js";

// ---------------------------------------------------------------------------
// WIRING (DB-free)
// ---------------------------------------------------------------------------

describe("helpcenterHoldingPayloadSchema", () => {
  it("defaults trigger to sweep for empty scheduled payloads", () => {
    expect(helpcenterHoldingPayloadSchema.parse({})).toEqual({ trigger: "sweep" });
    expect(helpcenterHoldingPayloadSchema.parse({ trigger: "manual" })).toEqual({
      trigger: "manual",
    });
  });

  it("rejects an unknown trigger and unknown keys (strict)", () => {
    expect(helpcenterHoldingPayloadSchema.safeParse({ trigger: "bogus" }).success).toBe(false);
    expect(helpcenterHoldingPayloadSchema.safeParse({ trigger: "sweep", extra: 1 }).success).toBe(
      false,
    );
  });
});

describe("helpcenterHoldingQueue config", () => {
  it("exposes the ~60s cron and singleton retry config", () => {
    expect(HELPCENTER_HOLDING_CRON).toBe("* * * * *");
    expect(helpcenterHoldingQueue.name).toBe(QUEUES.helpcenterHolding);
    expect(helpcenterHoldingQueue.workOptions.localConcurrency).toBe(1);
    expect(helpcenterHoldingQueue.queueOptions.policy).toBe("singleton");
    // SPEC §14.5 retry policy still applies (shared via defineQueue).
    expect(helpcenterHoldingQueue.queueOptions.retryLimit).toBe(5);
    expect(helpcenterHoldingQueue.queueOptions.deadLetter).toBe(DEAD_LETTER_QUEUE);
  });
});

describe("holdingDelayMinutes", () => {
  it("defaults to 3 minutes when unset or blank", () => {
    expect(holdingDelayMinutes({})).toBe(HELPCENTER_HOLDING_DEFAULT_MIN);
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "" })).toBe(HELPCENTER_HOLDING_DEFAULT_MIN);
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "  " })).toBe(
      HELPCENTER_HOLDING_DEFAULT_MIN,
    );
  });

  it("honours a positive override and ignores garbage / non-positive values", () => {
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "5" })).toBe(5);
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "0.5" })).toBe(0.5);
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "nope" })).toBe(
      HELPCENTER_HOLDING_DEFAULT_MIN,
    );
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "0" })).toBe(HELPCENTER_HOLDING_DEFAULT_MIN);
    expect(holdingDelayMinutes({ HELPCENTER_HOLDING_MIN: "-3" })).toBe(
      HELPCENTER_HOLDING_DEFAULT_MIN,
    );
  });
});

// ---------------------------------------------------------------------------
// BEHAVIOUR (DB-backed, chaty_test)
// ---------------------------------------------------------------------------

const db = getAppDb();
const createdTenantIds: string[] = [];

async function newTenant(): Promise<string> {
  const suffix = randomUUID();
  const [row] = await db
    .insert(tenants)
    .values({
      name: "Holding Sweep Test Shop",
      slug: `holding-test-${suffix}`,
      publicKey: `pk_test_holding_${suffix}`,
      settings: { currency: "usd" },
    })
    .returning({ id: tenants.id });
  createdTenantIds.push(row!.id);
  return row!.id;
}

async function seedConversation(tenantId: string): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(conversations)
      .values({ tenantId, channel: "telegram" })
      .returning({ id: conversations.id });
    return row!.id;
  });
}

let nextMsgId = 4200;

/** Seed a help request `ageMinutes` old with the given status / holding state. */
async function seedRequest(
  tenantId: string,
  conversationId: string,
  opts: { ageMinutes: number; status?: string; holdingSentAt?: Date },
): Promise<string> {
  const createdAt = new Date(Date.now() - opts.ageMinutes * 60_000);
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramHelpRequests)
      .values({
        tenantId,
        conversationId,
        question: "ask?",
        groupChatId: "-100holdingtest",
        topicId: 1,
        questionMessageId: nextMsgId++,
        status: opts.status ?? "pending",
        createdAt,
        ...(opts.holdingSentAt !== undefined ? { holdingSentAt: opts.holdingSentAt } : {}),
      })
      .returning({ id: telegramHelpRequests.id });
    return row!.id;
  });
}

async function getRequest(tenantId: string, requestId: string) {
  return withTenant(tenantId, async (tx) => {
    return tx.query.telegramHelpRequests.findFirst({
      where: (r, { and, eq }) => and(eq(r.tenantId, tenantId), eq(r.id, requestId)),
    });
  });
}

/** A recording fake bot — only sendMessage is exercised; the rest satisfy the port. */
function makeFakeBot() {
  const sends: Array<{ chatId: number | string; text: string }> = [];
  const bot: TelegramBotClient = {
    async getMe() {
      return { ok: true, id: 1, username: "holding_bot" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage(chatId, text) {
      sends.push({ chatId, text });
      return { ok: true, messageId: 9000 + sends.length };
    },
    async getChat() {
      return { ok: true };
    },
    async getChatMember() {
      return { ok: true };
    },
    async createForumTopic() {
      return { ok: true, threadId: 1 };
    },
    async pinChatMessage() {
      return { ok: true };
    },
  };
  return { bot, sends };
}

afterAll(async () => {
  // FK cascade (tenants → conversations → telegram_help_requests) via the ops role.
  for (const id of createdTenantIds) {
    await dangerouslyCrossTenantDb().execute(`delete from tenants where id = '${id}'`);
  }
  await closePools();
});

describe("runHelpcenterHoldingSweep (DB-backed)", () => {
  it("nudges only past-delay pending requests once, and a re-sweep sends nothing", async () => {
    const tenantId = await newTenant();

    // conversationId doubles as the customer's external chat id (injected resolver),
    // so recorded sends map straight back to the request under test.
    const convDueOld = await seedConversation(tenantId);
    const convDueRecent = await seedConversation(tenantId);
    const convFresh = await seedConversation(tenantId);
    const convAnswered = await seedConversation(tenantId);
    const convAlreadySent = await seedConversation(tenantId);

    const reqDueOld = await seedRequest(tenantId, convDueOld, { ageMinutes: 10 }); // DUE
    const reqDueRecent = await seedRequest(tenantId, convDueRecent, { ageMinutes: 4 }); // DUE
    const reqFresh = await seedRequest(tenantId, convFresh, { ageMinutes: 1 }); // too new
    const reqAnswered = await seedRequest(tenantId, convAnswered, {
      ageMinutes: 10,
      status: "answered",
    }); // answered → excluded
    const holdingAt = new Date(Date.now() - 5 * 60_000);
    const reqAlreadySent = await seedRequest(tenantId, convAlreadySent, {
      ageMinutes: 10,
      holdingSentAt: holdingAt,
    }); // already nudged → excluded

    const { bot, sends } = makeFakeBot();
    const deps = {
      holdingMinutes: 3,
      // Only THIS tenant gets the fake bot; other tenants' residue → null → skipped.
      resolveBotClient: async (tid: string) => (tid === tenantId ? bot : null),
      resolveCustomer: async (_tid: string, conversationId: string) => ({
        externalUserId: conversationId,
        name: null,
      }),
    };

    const first = await runHelpcenterHoldingSweep(deps);

    // Exactly the two due requests were nudged, each once, with the holding text.
    expect(first.sent).toBe(2);
    expect(sends).toHaveLength(2);
    expect(sends.map((s) => s.chatId).sort()).toEqual([convDueOld, convDueRecent].sort());
    expect(sends.every((s) => s.text === HELPCENTER_HOLDING_MESSAGE)).toBe(true);

    // holding_sent_at stamped on exactly the two nudged rows.
    expect((await getRequest(tenantId, reqDueOld))?.holdingSentAt).not.toBeNull();
    expect((await getRequest(tenantId, reqDueRecent))?.holdingSentAt).not.toBeNull();
    // Untouched: fresh, answered, and the previously-nudged request (unchanged stamp).
    expect((await getRequest(tenantId, reqFresh))?.holdingSentAt ?? null).toBeNull();
    expect((await getRequest(tenantId, reqAnswered))?.holdingSentAt ?? null).toBeNull();
    expect((await getRequest(tenantId, reqAlreadySent))?.holdingSentAt?.getTime()).toBe(
      holdingAt.getTime(),
    );

    // Second sweep: the two nudged rows are now excluded (holding_sent_at set) →
    // no new sends, at-most-once holding message honoured.
    const second = await runHelpcenterHoldingSweep(deps);
    expect(second.sent).toBe(0);
    expect(sends).toHaveLength(2);
  });
});
