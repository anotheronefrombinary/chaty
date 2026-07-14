/**
 * Telegram group-inbox services (SPEC §11.1 extension).
 *
 * The tenant's own bot is added to one or more supergroups; each becomes a
 * capacity slot for per-conversation forum topics. A bot cannot enumerate its
 * groups (Telegram has no API for that), so a row is CAPTURED when the bot is
 * added (my_chat_member update) and its live state (is_forum / admin /
 * manage-topics) is REFRESHED on demand. The tenant then picks which groups go
 * into the capacity POOL; each customer conversation is ALLOCATED one topic in
 * the first eligible pool group, overflowing to the next group once one hits its
 * ~5000-topic ceiling. An operator's in-topic reply is routed back to the right
 * conversation via the reverse (group, topic) lookup. Order alerts land in a
 * pinned "Orders" forum topic per primary pool group.
 *
 * Iron rule 2: every function opens its own withTenant(tenantId, …) — no bare
 * db calls, hand-written tenant_id predicates ride along RLS. The Telegram
 * transport is INJECTED (`TelegramBotClient`) so these are unit-testable with a
 * fake — this module never decrypts a token or touches the network directly.
 */
import { telegramConversationTopics, telegramGroups, withTenant } from "@chaty/db";
import { CoreError } from "../../products/errors";
import { drizzleOperators } from "../../products/operators";
import type { TelegramBotClient } from "./client";

/** A telegram_groups row as selected. */
export type TelegramGroupRow = typeof telegramGroups.$inferSelect;

/** The (group chat id, forum topic id) a caller sends into. */
export interface TelegramTopicRef {
  groupChatId: string;
  topicId: number;
}

/**
 * Capture (or refresh the title of) a group the bot was just added to. Called by
 * the webhook on a my_chat_member update — the ONLY moment we learn a chat id.
 * Upsert on (tenant, chat_id); returns the group id.
 */
export async function captureGroup(
  tenantId: string,
  chatId: string,
  title: string | null,
): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(telegramGroups)
      .values({ tenantId, chatId, title })
      .onConflictDoUpdate({
        target: [telegramGroups.tenantId, telegramGroups.chatId],
        set: { title, updatedAt: new Date() },
      })
      .returning({ id: telegramGroups.id });
    if (!row) throw new Error("captureGroup: upsert returned no row");
    return row.id;
  });
}

/**
 * Re-read each group's live state from Telegram (is_forum / title / bot admin
 * status / manage-topics right) and stamp detected_at. Best-effort PER GROUP: a
 * failure on one group never aborts the others. Returns the refreshed rows
 * (listGroups order). If the bot identity can't be read (getMe failed) the rows
 * are returned unchanged.
 */
export async function refreshGroups(
  tenantId: string,
  botClient: TelegramBotClient,
): Promise<TelegramGroupRow[]> {
  const groups = await listGroups(tenantId);

  const me = await botClient.getMe();
  if (!me.ok || typeof me.id !== "number") return groups;
  const botUserId = me.id;

  const updates: Array<{ id: string; set: Partial<typeof telegramGroups.$inferInsert> }> = [];
  for (const g of groups) {
    try {
      const [chat, member] = await Promise.all([
        botClient.getChat(g.chatId),
        botClient.getChatMember(g.chatId, botUserId),
      ]);
      const now = new Date();
      const set: Partial<typeof telegramGroups.$inferInsert> = { detectedAt: now, updatedAt: now };
      if (chat.ok) {
        if (typeof chat.isForum === "boolean") set.isForum = chat.isForum;
        if (typeof chat.title === "string") set.title = chat.title;
      }
      if (member.ok) {
        const isAdmin = member.status === "administrator" || member.status === "creator";
        set.botIsAdmin = isAdmin;
        // can_manage_topics is only meaningful for an admin; a creator holds it
        // implicitly (Telegram omits the flag for creators).
        set.canManageTopics =
          isAdmin && (member.status === "creator" || member.canManageTopics === true);
      }
      updates.push({ id: g.id, set });
    } catch {
      // best-effort: a single group's refresh failure must not abort the rest.
    }
  }

  if (updates.length > 0) {
    await withTenant(tenantId, async (tx) => {
      const { and, eq } = drizzleOperators();
      for (const u of updates) {
        await tx
          .update(telegramGroups)
          .set(u.set)
          .where(and(eq(telegramGroups.id, u.id), eq(telegramGroups.tenantId, tenantId)));
      }
    });
  }

  return listGroups(tenantId);
}

/** All of the tenant's groups, pool-first (in_pool desc, position asc, created_at). */
export async function listGroups(tenantId: string): Promise<TelegramGroupRow[]> {
  return withTenant(tenantId, async (tx) => {
    return tx.query.telegramGroups.findMany({
      where: (g, { eq }) => eq(g.tenantId, tenantId),
      orderBy: (g, { asc, desc }) => [desc(g.inPool), asc(g.position), asc(g.createdAt)],
    });
  });
}

/**
 * Set the capacity pool to exactly `groupIds`, in order: each listed group gets
 * in_pool=true and position=its index; every other group of the tenant is
 * cleared (in_pool=false, position=0). The ids must all belong to the tenant.
 */
export async function setPool(tenantId: string, groupIds: string[]): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const { and, eq, inArray, notInArray } = drizzleOperators();

    if (groupIds.length > 0) {
      const owned = await tx
        .select({ id: telegramGroups.id })
        .from(telegramGroups)
        .where(and(eq(telegramGroups.tenantId, tenantId), inArray(telegramGroups.id, groupIds)));
      if (owned.length !== new Set(groupIds).size) {
        throw new CoreError("validation", "setPool: some group ids do not belong to the tenant");
      }
    }

    // Clear every group NOT in the new pool.
    await tx
      .update(telegramGroups)
      .set({ inPool: false, position: 0, updatedAt: new Date() })
      .where(
        groupIds.length > 0
          ? and(eq(telegramGroups.tenantId, tenantId), notInArray(telegramGroups.id, groupIds))
          : eq(telegramGroups.tenantId, tenantId),
      );

    // Select the listed groups in order.
    for (let i = 0; i < groupIds.length; i++) {
      await tx
        .update(telegramGroups)
        .set({ inPool: true, position: i, updatedAt: new Date() })
        .where(and(eq(telegramGroups.id, groupIds[i]!), eq(telegramGroups.tenantId, tenantId)));
    }
  });
}

/**
 * Return the forum topic a conversation is bound to, allocating one on first
 * use. If a mapping already exists it is returned as-is (idempotent). Otherwise
 * the first ELIGIBLE pool group (in_pool AND is_forum AND bot admin AND can
 * manage topics AND topic_count < capacity, by position) gets a fresh topic;
 * when the primary group is full/ineligible the next pool group is used
 * (the 5000-cap overflow). Returns null when no eligible group exists or the
 * topic couldn't be created.
 */
export async function allocateTopic(
  tenantId: string,
  conversationId: string,
  botClient: TelegramBotClient,
  opts: { name: string },
): Promise<TelegramTopicRef | null> {
  // Already allocated? Return the existing binding.
  const existing = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ groupChatId: telegramGroups.chatId, topicId: telegramConversationTopics.topicId })
      .from(telegramConversationTopics)
      .innerJoin(telegramGroups, eq(telegramConversationTopics.groupId, telegramGroups.id))
      .where(
        and(
          eq(telegramConversationTopics.tenantId, tenantId),
          eq(telegramConversationTopics.conversationId, conversationId),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  });
  if (existing) return { groupChatId: existing.groupChatId, topicId: existing.topicId };

  // Pick the first eligible pool group (overflow skips full/ineligible ones).
  const group = await withTenant(tenantId, async (tx) => {
    const { and, eq, lt } = drizzleOperators();
    const rows = await tx
      .select({ id: telegramGroups.id, chatId: telegramGroups.chatId })
      .from(telegramGroups)
      .where(
        and(
          eq(telegramGroups.tenantId, tenantId),
          eq(telegramGroups.inPool, true),
          eq(telegramGroups.isForum, true),
          eq(telegramGroups.botIsAdmin, true),
          eq(telegramGroups.canManageTopics, true),
          lt(telegramGroups.topicCount, telegramGroups.topicCapacity),
        ),
      )
      .orderBy(telegramGroups.position) // ascending by default (0 = primary)
      .limit(1);
    return rows[0] ?? null;
  });
  if (!group) return null;

  const topic = await botClient.createForumTopic(group.chatId, opts.name);
  if (!topic.ok || typeof topic.threadId !== "number") return null;
  const topicId = topic.threadId;

  try {
    await withTenant(tenantId, async (tx) => {
      const { and, eq, sql } = drizzleOperators();
      await tx
        .insert(telegramConversationTopics)
        .values({ tenantId, conversationId, groupId: group.id, topicId });
      await tx
        .update(telegramGroups)
        .set({ topicCount: sql`${telegramGroups.topicCount} + 1`, updatedAt: new Date() })
        .where(and(eq(telegramGroups.id, group.id), eq(telegramGroups.tenantId, tenantId)));
    });
  } catch (err) {
    // Same-conversation race: another caller bound a topic between our
    // existing-check and this insert (unique (tenant, conversation) → 23505).
    // Honor the `| null` contract — return the winning binding rather than throw.
    // The topic we just created is abandoned (rare; bounded).
    const code =
      (err as { code?: string })?.code ??
      (err as { cause?: { code?: string } })?.cause?.code;
    if (code === "23505") {
      const won = await withTenant(tenantId, async (tx) => {
        const { and, eq } = drizzleOperators();
        const rows = await tx
          .select({
            groupChatId: telegramGroups.chatId,
            topicId: telegramConversationTopics.topicId,
          })
          .from(telegramConversationTopics)
          .innerJoin(telegramGroups, eq(telegramConversationTopics.groupId, telegramGroups.id))
          .where(
            and(
              eq(telegramConversationTopics.tenantId, tenantId),
              eq(telegramConversationTopics.conversationId, conversationId),
            ),
          )
          .limit(1);
        return rows[0] ?? null;
      });
      if (won) return { groupChatId: won.groupChatId, topicId: won.topicId };
    }
    throw err;
  }

  return { groupChatId: group.chatId, topicId };
}

/**
 * Reverse lookup for operator-reply routing: given the group chat id + forum
 * topic id an operator replied in, return the bound conversation id (or null).
 */
export async function resolveConversationByTopic(
  tenantId: string,
  groupChatId: string,
  topicId: number,
): Promise<string | null> {
  return withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({ conversationId: telegramConversationTopics.conversationId })
      .from(telegramConversationTopics)
      .innerJoin(telegramGroups, eq(telegramConversationTopics.groupId, telegramGroups.id))
      .where(
        and(
          eq(telegramConversationTopics.tenantId, tenantId),
          eq(telegramGroups.chatId, groupChatId),
          eq(telegramConversationTopics.topicId, topicId),
        ),
      )
      .limit(1);
    return rows[0]?.conversationId ?? null;
  });
}

/**
 * Ensure the primary pool group (in_pool, lowest position) has an "Orders" forum
 * topic, creating + pinning an intro message once. Idempotent: a second call
 * returns the stored topic without touching Telegram. Returns null when there is
 * no pool group or the topic couldn't be created.
 */
export async function ensureOrdersTopic(
  tenantId: string,
  botClient: TelegramBotClient,
): Promise<TelegramTopicRef | null> {
  const group = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        id: telegramGroups.id,
        chatId: telegramGroups.chatId,
        ordersTopicId: telegramGroups.ordersTopicId,
      })
      .from(telegramGroups)
      .where(and(eq(telegramGroups.tenantId, tenantId), eq(telegramGroups.inPool, true)))
      .orderBy(telegramGroups.position) // ascending by default (position 0 = primary)
      .limit(1);
    return rows[0] ?? null;
  });
  if (!group) return null;

  if (typeof group.ordersTopicId === "number") {
    return { groupChatId: group.chatId, topicId: group.ordersTopicId };
  }

  const topic = await botClient.createForumTopic(group.chatId, "Orders");
  if (!topic.ok || typeof topic.threadId !== "number") return null;
  const topicId = topic.threadId;

  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(telegramGroups)
      .set({ ordersTopicId: topicId, updatedAt: new Date() })
      .where(and(eq(telegramGroups.id, group.id), eq(telegramGroups.tenantId, tenantId)));
  });

  // Best-effort: an intro message pinned into the topic (ignore failures).
  const intro = await botClient.sendMessage(
    group.chatId,
    "📦 Order notifications will appear here.",
    { messageThreadId: topicId },
  );
  if (intro.ok && typeof intro.messageId === "number") {
    await botClient.pinChatMessage(group.chatId, intro.messageId);
  }

  return { groupChatId: group.chatId, topicId };
}

/**
 * Ensure the primary pool group has an "AI Agent Helpcenter" forum topic — where
 * the agent posts a question when it's missing info and reads the team's reply
 * (ask-a-human escalation, §11.1). Idempotent on the stored helpcenterTopicId.
 * Null when the tenant has no pool group. Best-effort intro + pin.
 */
export async function ensureHelpcenterTopic(
  tenantId: string,
  botClient: TelegramBotClient,
): Promise<TelegramTopicRef | null> {
  const group = await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    const rows = await tx
      .select({
        id: telegramGroups.id,
        chatId: telegramGroups.chatId,
        helpcenterTopicId: telegramGroups.helpcenterTopicId,
      })
      .from(telegramGroups)
      .where(and(eq(telegramGroups.tenantId, tenantId), eq(telegramGroups.inPool, true)))
      .orderBy(telegramGroups.position)
      .limit(1);
    return rows[0] ?? null;
  });
  if (!group) return null;

  if (typeof group.helpcenterTopicId === "number") {
    return { groupChatId: group.chatId, topicId: group.helpcenterTopicId };
  }

  const topic = await botClient.createForumTopic(group.chatId, "AI Agent Helpcenter");
  if (!topic.ok || typeof topic.threadId !== "number") return null;
  const topicId = topic.threadId;

  await withTenant(tenantId, async (tx) => {
    const { and, eq } = drizzleOperators();
    await tx
      .update(telegramGroups)
      .set({ helpcenterTopicId: topicId, updatedAt: new Date() })
      .where(and(eq(telegramGroups.id, group.id), eq(telegramGroups.tenantId, tenantId)));
  });

  const intro = await botClient.sendMessage(
    group.chatId,
    "🤝 When the AI agent needs a human, it will ask here. Reply to its message and it will answer the customer with what you said.",
    { messageThreadId: topicId },
  );
  if (intro.ok && typeof intro.messageId === "number") {
    await botClient.pinChatMessage(group.chatId, intro.messageId);
  }

  return { groupChatId: group.chatId, topicId };
}
