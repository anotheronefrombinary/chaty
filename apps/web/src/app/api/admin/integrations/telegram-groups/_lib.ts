/**
 * Server-side service for the admin Telegram group-pool routes (SPEC §11.1
 * group-inbox extension / §15.2 "Integrations → Telegram groups"). Not a route
 * file — holds the tenant-scoped logic the thin route handlers ride over, and is
 * the unit under test in telegram-groups.test.ts (so it must NOT import the
 * `@/lib/guard` path alias the vitest runner doesn't resolve; it reaches
 * GuardError through the relative path like the tags/business-facts services).
 *
 * All the real work lives in @chaty/core (listGroups / refreshGroups / setPool,
 * each of which opens its own withTenant — iron rule 2). This layer only:
 *   - maps a telegram_groups row to a client-safe DTO (no tenant_id / timestamps
 *     beyond detected_at; the table carries no secrets, but we still whitelist),
 *   - enforces the connect-first precondition for a live detect (the tenant must
 *     have connected its bot before we can query Telegram for its groups),
 *   - validates the pool body (uuid[]).
 */
import {
  ensureHelpcenterTopic,
  ensureOrdersTopic,
  listGroups,
  refreshGroups,
  resolveTenantTelegramBotClient,
  setPool,
  type TelegramBotClient,
  type TelegramGroupRow,
} from "@chaty/core";
import { z } from "zod";
import { GuardError } from "../../../../../lib/guard";

/** Client-safe projection of a telegram_groups row (no tenant_id, no secrets). */
export interface TelegramGroupDto {
  id: string;
  /** Telegram supergroup chat id (negative), as text. */
  chatId: string;
  title: string | null;
  isForum: boolean;
  botIsAdmin: boolean;
  canManageTopics: boolean;
  inPool: boolean;
  position: number;
  topicCount: number;
  topicCapacity: number;
  ordersTopicId: number | null;
  helpcenterTopicId: number | null;
  /** last time live state was refreshed from Telegram (ISO), or null. */
  detectedAt: string | null;
}

function toIso(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

export function toTelegramGroupDto(row: TelegramGroupRow): TelegramGroupDto {
  return {
    id: row.id,
    chatId: row.chatId,
    title: row.title,
    isForum: row.isForum,
    botIsAdmin: row.botIsAdmin,
    canManageTopics: row.canManageTopics,
    inPool: row.inPool,
    position: row.position,
    topicCount: row.topicCount,
    topicCapacity: row.topicCapacity,
    ordersTopicId: row.ordersTopicId,
    helpcenterTopicId: row.helpcenterTopicId,
    detectedAt: toIso(row.detectedAt),
  };
}

/** GET — the tenant's captured groups (pool-first), as DTOs. */
export async function listTelegramGroupDtos(
  tenantId: string,
): Promise<TelegramGroupDto[]> {
  const rows = await listGroups(tenantId);
  return rows.map(toTelegramGroupDto);
}

/** Injected for tests: resolve the tenant's live bot client (default = real). */
export interface DetectDeps {
  resolveBotClient?: (tenantId: string) => Promise<TelegramBotClient | null>;
}

/**
 * POST /detect — re-read each captured group's live state from Telegram. Requires
 * the tenant to have an ACTIVE telegram connection first: with none,
 * resolveTenantTelegramBotClient returns null and we surface a 409
 * `telegram_not_connected` (connect the bot, then detect). Otherwise delegates to
 * the best-effort per-group refreshGroups and returns the refreshed DTOs.
 */
export async function detectTelegramGroups(
  tenantId: string,
  deps: DetectDeps = {},
): Promise<TelegramGroupDto[]> {
  const resolve = deps.resolveBotClient ?? resolveTenantTelegramBotClient;
  const botClient = await resolve(tenantId);
  if (!botClient) {
    throw new GuardError(
      409,
      "telegram_not_connected",
      "Connect your Telegram bot first, then detect its groups.",
    );
  }
  const rows = await refreshGroups(tenantId, botClient);
  return rows.map(toTelegramGroupDto);
}

/** Body for POST /pool — the ordered set of group ids to make the capacity pool. */
export const poolBodySchema = z.object({
  groupIds: z.array(z.uuid()),
});
export type PoolBody = z.infer<typeof poolBodySchema>;

/**
 * POST /pool — set the capacity pool to exactly `groupIds` in order. setPool
 * validates every id belongs to the tenant (a foreign id → CoreError validation
 * → 400, the isolation convention's uniform reject).
 */
export async function setTelegramGroupPool(
  tenantId: string,
  groupIds: string[],
): Promise<void> {
  await setPool(tenantId, groupIds);
}

/**
 * After the pool is set, EAGERLY create the two standing topics in the primary
 * pool group — "Orders" (order alerts) and "AI Agent Helpcenter" (ask-a-human) —
 * so the operator sees them the moment they save, instead of on the first order.
 * Best-effort and idempotent (ensure*Topic no-op if already created / no pool /
 * bot unreachable): a Telegram failure never fails the pool save.
 */
export async function provisionPoolTopics(
  tenantId: string,
  deps: DetectDeps = {},
): Promise<{ orders: boolean; helpcenter: boolean }> {
  const resolve = deps.resolveBotClient ?? resolveTenantTelegramBotClient;
  const botClient = await resolve(tenantId).catch(() => null);
  if (!botClient) return { orders: false, helpcenter: false };
  const orders = await ensureOrdersTopic(tenantId, botClient).catch(() => null);
  const helpcenter = await ensureHelpcenterTopic(tenantId, botClient).catch(() => null);
  return { orders: orders !== null, helpcenter: helpcenter !== null };
}
