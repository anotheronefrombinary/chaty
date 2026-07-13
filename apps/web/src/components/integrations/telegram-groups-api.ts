/**
 * Client contract for the Telegram group-pool admin API (SPEC §11.1 group-inbox
 * extension / §15.2). The ONLY module in apps/web that talks to
 * /api/admin/integrations/telegram-groups*. Types are declared locally so the
 * browser bundle never chains into the pg-backed server modules — same posture
 * as channels-api.ts. Rows carry no secrets (only public group metadata).
 */
import { apiFetch } from "@/lib/api";

export interface TelegramGroup {
  id: string;
  /** Telegram supergroup chat id (negative), as text. */
  chatId: string;
  title: string | null;
  /** forum (topics) enabled on the supergroup */
  isForum: boolean;
  /** our bot is an administrator in the group */
  botIsAdmin: boolean;
  /** the bot admin holds the Manage Topics right (createForumTopic needs it) */
  canManageTopics: boolean;
  /** selected into the conversation-topic capacity pool */
  inPool: boolean;
  /** pool ordering for overflow (0 = primary; order alerts land here) */
  position: number;
  topicCount: number;
  topicCapacity: number;
  /** the pinned "Orders" forum topic id, once created */
  ordersTopicId: number | null;
  /** last time live state was refreshed from Telegram (ISO), or null */
  detectedAt: string | null;
}

/** List the tenant's captured groups (pool-first). */
export function getTelegramGroups(): Promise<{ groups: TelegramGroup[] }> {
  return apiFetch<{ groups: TelegramGroup[] }>(
    "/api/admin/integrations/telegram-groups",
  );
}

/**
 * Re-read each group's live state from Telegram and return the refreshed list.
 * Throws ApiError("telegram_not_connected", 409) when no bot is connected yet.
 */
export function detectTelegramGroups(): Promise<{ groups: TelegramGroup[] }> {
  return apiFetch<{ groups: TelegramGroup[] }>(
    "/api/admin/integrations/telegram-groups/detect",
    { method: "POST" },
  );
}

/** Set the capacity pool to exactly `groupIds`, in order. */
export function setTelegramPool(groupIds: string[]): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(
    "/api/admin/integrations/telegram-groups/pool",
    { method: "POST", body: JSON.stringify({ groupIds }) },
  );
}
