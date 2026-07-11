/**
 * Wiring between the agent's handoff port and the @chaty/core Notifier (SPEC
 * §14.4, §5.5).
 *
 * The agent's request_human_handoff tool calls a HandoffNotifier.notify(notice)
 * with only { tenantId, conversationId, reason, contact? }. §14.4 wants the
 * owner alert to carry the customer's last three lines plus a deep link into the
 * admin conversation — enrichment that needs a DB read and the app's base URL,
 * both of which live here, not in the agent. So this adapter fetches the lines,
 * builds the link, and forwards a full HandoffAlert to the injected Notifier.
 *
 * Everything here is best-effort: a notification failure must never break a
 * customer reply (the tool already try/catches; this is defense in depth).
 */
import type { HandoffNotifier } from "@chaty/agent";
import {
  type LowCreditsAlert,
  type Notifier,
} from "@chaty/core";
import { FanoutNotifier } from "../notify";
import type { RateLimiter } from "./rate-limit";
import { DAY_MS } from "./constants";
import { getLastLines } from "./conversation";
import type { PublicTenant } from "./tenant";

/** Admin base URL for §14.4 deep links. */
export function adminBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.ADMIN_BASE_URL ?? env.BETTER_AUTH_URL ?? "http://localhost:3000";
  return raw.replace(/\/+$/, "");
}

/**
 * The owner Notifier the chat handler injects for handoff / low-credit alerts
 * (§14.4). FanoutNotifier reads the tenant's notification_routes and dispatches
 * through the credential-gated platform Telegram bot while still emitting the v1
 * structured audit line; it no-ops safely when TELEGRAM_BOT_TOKEN is unset.
 */
export function resolveNotifier(): Notifier {
  return new FanoutNotifier();
}

/**
 * Adapt a core Notifier to the agent's HandoffNotifier port, enriching each
 * handoff with the §14.4 last-three-lines + admin deep link.
 */
export function createHandoffNotifier(
  core: Notifier,
  opts: { env?: Record<string, string | undefined> } = {},
): HandoffNotifier {
  const base = adminBaseUrl(opts.env);
  return {
    async notify(notice) {
      try {
        const lastLines = await getLastLines(notice.tenantId, notice.conversationId, 3);
        await core.handoff({
          tenantId: notice.tenantId,
          conversationId: notice.conversationId,
          reason: notice.reason,
          ...(notice.contactEmail ? { contactEmail: notice.contactEmail } : {}),
          ...(notice.contactPhone ? { contactPhone: notice.contactPhone } : {}),
          lastLines,
          deepLink: `${base}/conversations/${notice.conversationId}`,
        });
      } catch {
        /* best-effort: never break the reply on a notify failure */
      }
    },
  };
}

/**
 * Fire the §5.5 low-credit owner alert, throttled to at most one per day per
 * tenant PER KIND via the rate-limit store. Best-effort.
 *
 * The throttle bucket is namespaced by `kind` (`lowcredits:<tenant>:<kind>`) so
 * the two alerts never share a daily slot: a "zero" (bot-offline) alert — the
 * more urgent, action-required one — must still fire even when a "threshold"
 * (10%-remaining) heads-up already went out earlier the same day. A shared
 * bucket would let the earlier threshold alert silently suppress the zero alert
 * for up to 24h, hiding the fact that the assistant went offline.
 */
export async function notifyLowCreditsThrottled(
  core: Notifier,
  rateLimiter: RateLimiter,
  tenant: Pick<PublicTenant, "id" | "name" | "creditBalance">,
  kind: LowCreditsAlert["kind"] = "zero",
): Promise<void> {
  const { allowed } = await rateLimiter.hit(`lowcredits:${tenant.id}:${kind}`, 1, DAY_MS);
  if (!allowed) return; // already alerted today for this kind
  try {
    await core.lowCredits({
      tenantId: tenant.id,
      tenantName: tenant.name,
      creditBalance: tenant.creditBalance,
      kind,
    });
  } catch {
    /* best-effort */
  }
}
