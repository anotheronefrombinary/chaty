/**
 * Admin Telegram group-pool route-service tests (SPEC §11.1 group-inbox
 * extension / §15.2) against a live DB with throwaway tenants. Proves the
 * contract the three thin handlers ride over:
 *   - GET   listTelegramGroupDtos → a client-safe DTO (public fields only; no
 *           tenant_id / created_at / updated_at leak) in pool-first order;
 *   - POST  /detect → the connect-first precondition: with no bot connected the
 *           service raises GuardError `telegram_not_connected` (the 409 the
 *           handler returns); with a (fake) bot client it refreshes and returns
 *           the live-state DTOs;
 *   - POST  /pool → zod rejects a non-uuid[] body; setTelegramGroupPool applies
 *           the ordered pool via the core service; a FOREIGN group id is rejected
 *           (tenant isolation — a cross-tenant id is invisible → uniform reject).
 *
 * The session-auth guard (requireTenant) is the shared guard wired identically
 * on every /api/admin/* route (covered by the guard suite) and is intentionally
 * out of this service's scope — the routes here start with it exactly like their
 * siblings (channels/route.ts, tags/route.ts).
 *
 * DB-backed because RLS is a DB property, not mockable. Each test provisions its
 * OWN tenant so pool-ordering state never bleeds across cases; tenants are torn
 * down via the FK cascade in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closePools,
  getAppDb,
  telegramGroups,
  tenantMembers,
  tenants,
  user as userTable,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "@chaty/core";
import type {
  TelegramBotClient,
  TelegramChatMemberResult,
  TelegramGetChatResult,
} from "@chaty/core";
import { GuardError } from "../../../../../lib/guard";
import {
  detectTelegramGroups,
  listTelegramGroupDtos,
  poolBodySchema,
  setTelegramGroupPool,
  toTelegramGroupDto,
} from "./_lib";

const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];

async function createUser(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const id = `u_${suffix}`;
  await getAppDb()
    .insert(userTable)
    .values({ id, name: `TG ${suffix}`, email: `${suffix}@example.test` });
  createdUserIds.push(id);
  return id;
}

async function createTenant(): Promise<string> {
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const [row] = await getAppDb()
    .insert(tenants)
    .values({
      name: `TG ${suffix}`,
      slug: `tg-groups-test-${suffix}`,
      publicKey: `pk_test_tggroups_${suffix}`,
      settings: {},
    })
    .returning({ id: tenants.id });
  const tenantId = row!.id;
  createdTenantIds.push(tenantId);
  const userId = await createUser();
  await withTenant(tenantId, (tx) =>
    tx.insert(tenantMembers).values({ tenantId, userId, role: "owner" }),
  );
  return tenantId;
}

interface SeedGroup {
  chatId: string;
  title?: string | null;
  isForum?: boolean;
  botIsAdmin?: boolean;
  canManageTopics?: boolean;
  inPool?: boolean;
  position?: number;
  topicCount?: number;
}

async function seedGroup(tenantId: string, o: SeedGroup): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramGroups)
      .values({
        tenantId,
        chatId: o.chatId,
        title: o.title ?? null,
        isForum: o.isForum ?? false,
        botIsAdmin: o.botIsAdmin ?? false,
        canManageTopics: o.canManageTopics ?? false,
        inPool: o.inPool ?? false,
        position: o.position ?? 0,
        topicCount: o.topicCount ?? 0,
      })
      .returning({ id: telegramGroups.id });
    return row!.id;
  });
}

/** Minimal recording fake TelegramBotClient — no network, no token. */
function makeFakeBot(opts: {
  getChat?: (chatId: number | string) => TelegramGetChatResult;
  getChatMember?: (chatId: number | string, userId: number) => TelegramChatMemberResult;
} = {}): TelegramBotClient {
  return {
    async getMe() {
      return { ok: true, id: 42, username: "test_bot" };
    },
    async setWebhook() {
      return { ok: true };
    },
    async deleteWebhook() {
      return { ok: true };
    },
    async sendMessage() {
      return { ok: true, messageId: 1 };
    },
    async getChat(chatId) {
      return opts.getChat
        ? opts.getChat(chatId)
        : { ok: true, isForum: true, title: "Refreshed", type: "supergroup" };
    },
    async getChatMember(chatId, userId) {
      return opts.getChatMember
        ? opts.getChatMember(chatId, userId)
        : { ok: true, status: "administrator", canManageTopics: true };
    },
    async createForumTopic() {
      return { ok: true, threadId: 1 };
    },
    async pinChatMessage() {
      return { ok: true };
    },
  };
}

beforeAll(() => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL unset — load /var/chaty/.env");
});

afterAll(async () => {
  const { inArray } = drizzleOperators();
  const db = getAppDb();
  if (createdTenantIds.length > 0) {
    await db.delete(tenants).where(inArray(tenants.id, createdTenantIds));
  }
  if (createdUserIds.length > 0) {
    await db.delete(userTable).where(inArray(userTable.id, createdUserIds));
  }
  await closePools();
});

describe("GET — listTelegramGroupDtos", () => {
  it("returns a client-safe DTO (no tenant_id / timestamps) in pool-first order", async () => {
    const tenantId = await createTenant();
    // Two pooled (positions 1,0) + one un-pooled: expect pool-first then position asc.
    await seedGroup(tenantId, { chatId: "-100200", title: "Second", inPool: true, position: 1 });
    await seedGroup(tenantId, { chatId: "-100100", title: "Primary", inPool: true, position: 0, isForum: true, botIsAdmin: true, canManageTopics: true, topicCount: 3 });
    await seedGroup(tenantId, { chatId: "-100999", title: "Bench", inPool: false });

    const dtos = await listTelegramGroupDtos(tenantId);
    expect(dtos.map((g) => g.chatId)).toEqual(["-100100", "-100200", "-100999"]);

    const primary = dtos[0]!;
    expect(primary).toEqual({
      id: primary.id,
      chatId: "-100100",
      title: "Primary",
      isForum: true,
      botIsAdmin: true,
      canManageTopics: true,
      inPool: true,
      position: 0,
      topicCount: 3,
      topicCapacity: 5000,
      ordersTopicId: null,
      helpcenterTopicId: null,
      detectedAt: null,
    });
    // No server-only columns leak through the DTO.
    expect(Object.keys(primary).sort()).not.toContain("tenantId");
    expect(Object.keys(primary)).not.toContain("createdAt");
    expect(Object.keys(primary)).not.toContain("updatedAt");
  });
});

describe("POST /detect — detectTelegramGroups", () => {
  it("raises telegram_not_connected (409) when no bot client resolves", async () => {
    const tenantId = await createTenant();
    await seedGroup(tenantId, { chatId: "-100777" });

    const err = await detectTelegramGroups(tenantId, { resolveBotClient: async () => null }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GuardError);
    expect((err as GuardError).status).toBe(409);
    expect((err as GuardError).code).toBe("telegram_not_connected");
  });

  it("refreshes live state from Telegram and returns the updated DTOs", async () => {
    const tenantId = await createTenant();
    // Seed a stale group (not forum, bot not admin) — the fake reports it live.
    await seedGroup(tenantId, { chatId: "-100888", title: "Stale", isForum: false, botIsAdmin: false });

    const bot = makeFakeBot();
    const dtos = await detectTelegramGroups(tenantId, { resolveBotClient: async () => bot });
    expect(dtos).toHaveLength(1);
    const g = dtos[0]!;
    // refreshGroups wrote the fake's live state + stamped detected_at.
    expect(g.isForum).toBe(true);
    expect(g.botIsAdmin).toBe(true);
    expect(g.canManageTopics).toBe(true);
    expect(g.title).toBe("Refreshed");
    expect(g.detectedAt).not.toBeNull();
  });
});

describe("POST /pool — validation + setTelegramGroupPool", () => {
  it("zod rejects a body that is not a uuid[] and accepts a good one", () => {
    expect(poolBodySchema.safeParse({ groupIds: "not-an-array" }).success).toBe(false);
    expect(poolBodySchema.safeParse({ groupIds: ["not-a-uuid"] }).success).toBe(false);
    expect(poolBodySchema.safeParse({}).success).toBe(false);
    const ok = poolBodySchema.safeParse({ groupIds: [crypto.randomUUID()] });
    expect(ok.success).toBe(true);
  });

  it("sets the ordered pool via the core service and clears the rest", async () => {
    const tenantId = await createTenant();
    const a = await seedGroup(tenantId, { chatId: "-100001" });
    const b = await seedGroup(tenantId, { chatId: "-100002" });
    const c = await seedGroup(tenantId, { chatId: "-100003", inPool: true, position: 0 });

    // Pool = [b, a] in that order; c must be cleared.
    await setTelegramGroupPool(tenantId, [b, a]);

    const dtos = await listTelegramGroupDtos(tenantId);
    const byId = Object.fromEntries(dtos.map((g) => [g.id, g]));
    expect(byId[b]).toMatchObject({ inPool: true, position: 0 });
    expect(byId[a]).toMatchObject({ inPool: true, position: 1 });
    expect(byId[c]).toMatchObject({ inPool: false, position: 0 });
  });

  it("rejects a foreign group id (tenant isolation — uniform reject)", async () => {
    const tenantA = await createTenant();
    const tenantB = await createTenant();
    const foreign = await seedGroup(tenantB, { chatId: "-100555" });

    // A cannot pool B's group — setPool validates ownership and throws.
    await expect(setTelegramGroupPool(tenantA, [foreign])).rejects.toBeDefined();

    // And B's group is untouched (still un-pooled).
    const bDtos = await listTelegramGroupDtos(tenantB);
    expect(bDtos.find((g) => g.id === foreign)).toMatchObject({ inPool: false });
  });
});

describe("toTelegramGroupDto — direct mapper", () => {
  it("serializes detected_at to ISO and omits server-only columns", () => {
    const now = new Date();
    const dto = toTelegramGroupDto({
      id: "11111111-1111-1111-1111-111111111111",
      tenantId: "22222222-2222-2222-2222-222222222222",
      chatId: "-100123",
      title: null,
      isForum: true,
      botIsAdmin: true,
      canManageTopics: false,
      inPool: true,
      position: 2,
      topicCount: 10,
      topicCapacity: 5000,
      ordersTopicId: 77,
      helpcenterTopicId: null,
      detectedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    expect(dto.detectedAt).toBe(now.toISOString());
    expect(dto.ordersTopicId).toBe(77);
    expect(Object.keys(dto)).not.toContain("tenantId");
    expect(Object.keys(dto)).not.toContain("createdAt");
  });
});
