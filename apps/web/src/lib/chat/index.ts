/**
 * @/lib/chat — the public widget endpoint logic (SPEC §4, §5, §14.1, §14.4).
 * The app/v1/** route files are thin wrappers over handleChat / handleAnonToken /
 * handleContact; the helpers are exported for tests and future channel adapters.
 */
export { handleChat, handleAnonToken, handleContact, type WidgetDeps } from "./handler";
export { reserveCredit, refundCredit, type ReserveResult } from "./reservation";
export {
  resolveConversation,
  saveUserMessage,
  saveAssistantMessage,
  getRecentHistory,
  getLastLines,
  type ResolveConversationResult,
  type ResolvedConversation,
} from "./conversation";
export { getTenantByPublicKey, type PublicTenant } from "./tenant";
export { checkOrigin, readAllowedDomains } from "./origin";
export { verifyTurnstile, turnstileConfigured } from "./turnstile";
export {
  InMemoryRateLimiter,
  PostgresRateLimiter,
  rateLimiter,
  type RateLimiter,
  type RateLimitResult,
} from "./rate-limit";
export {
  isPlatformPausedCached,
  PLATFORM_PAUSE_TTL_MS,
  __resetPlatformPauseCache,
  type PlatformPauseOptions,
} from "./platform";
export {
  createHandoffNotifier,
  notifyLowCreditsThrottled,
  resolveNotifier,
  adminBaseUrl,
} from "./notify";
export { isBudgetExceeded } from "./budget";
export { saveOfflineContact } from "./contact";
export {
  OFFLINE_FALLBACK,
  GENERIC_UNAVAILABLE,
  OUTCOME_HEADER,
  LIMITS,
  type ChatOutcome,
} from "./constants";
