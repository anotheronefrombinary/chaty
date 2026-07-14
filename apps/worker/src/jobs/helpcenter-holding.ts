/**
 * helpcenter_holding queue — SPEC §11.1/§11.4: the delayed ask-a-human "holding"
 * nudge. When the agent escalates a stuck conversation to the team's Helpcenter
 * topic and nobody has answered within a short delay, send the customer ONE brief
 * "I'm checking with my team" holding message so the thread never goes silent.
 *
 * Shape (jobs/types.ts): a single scheduled marker { trigger }. The handler runs
 * runHelpcenterHoldingSweep():
 *   - DISCOVERY is the documented §3 rollup-style BYPASSRLS exception — it reads
 *     (tenant_id, request_id, conversation_id) triples ONLY (no question text / no
 *     PII crosses the tenant boundary) for telegram_help_requests still
 *     status='pending', holding_sent_at IS NULL, and created before the holding
 *     cutoff.
 *   - The per-request WORK then runs the iron-rule path: resolve the tenant's own
 *     Telegram bot + the conversation's customer (each opens its own withTenant on
 *     the RLS-bound app role), send the holding message via the tenant bot, and
 *     stamp holding_sent_at (markHoldingSent, withTenant) so it fires at most once.
 *
 * Best-effort per request: any one failure (no bot connection, no customer, a Bot
 * API error, a DB hiccup) is swallowed and the sweep moves on — one bad request
 * never aborts the batch, and holding_sent_at is stamped ONLY after a confirmed
 * delivery, so a transient failure simply retries on the next tick. A request that
 * gets answered (status flips off 'pending') before the delay is excluded by the
 * discovery predicate, so no holding message is ever sent after an answer.
 *
 * DEDICATED queue (concurrency 1, singleton) keeps this off the other sweep lanes
 * and means at most one holding sweep is ever active cluster-wide.
 */
import {
  markHoldingSent,
  resolveConversationCustomer,
  resolveTenantTelegramBotClient,
  type TelegramBotClient,
} from "@chaty/core";
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { z } from "zod";
import { errorFields, log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, helpcenterHoldingPayloadSchema } from "./types.js";
import type { PgBoss } from "pg-boss";
import type { HelpcenterHoldingPayload } from "./types.js";

/** SPEC §11.1/§11.4 default holding delay: 3 minutes after the request was posted. */
export const HELPCENTER_HOLDING_DEFAULT_MIN = 3;

/** Cap per sweep run so a huge backlog drains over several ~60s ticks. */
export const HELPCENTER_HOLDING_SWEEP_LIMIT = 500;

/** Every minute (~60s) — tight enough that the nudge lands soon after the delay. */
export const HELPCENTER_HOLDING_CRON = "* * * * *";

/** The on-brand-neutral holding line delivered to the customer (once per request). */
export const HELPCENTER_HOLDING_MESSAGE =
  "Thanks for your patience — I'm checking with my team and will get back to you shortly.";

/**
 * The holding delay in minutes: HELPCENTER_HOLDING_MIN when set to a positive,
 * finite number, else the 3-minute default. Coerced to a number so it can only
 * ever be interpolated into SQL as a numeric literal (no injection surface).
 */
export function holdingDelayMinutes(env: Record<string, string | undefined> = process.env): number {
  const raw = env["HELPCENTER_HOLDING_MIN"];
  if (raw === undefined || raw.trim() === "") return HELPCENTER_HOLDING_DEFAULT_MIN;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return HELPCENTER_HOLDING_DEFAULT_MIN;
  return n;
}

/** Minimal cross-tenant read surface — injectable so tests need no ops role. */
export interface HoldingSweepDb {
  execute(query: string): Promise<{ rows: unknown[] }>;
}

const holdingRowSchema = z.strictObject({
  tenant_id: z.uuid(),
  request_id: z.uuid(),
  conversation_id: z.uuid(),
});

/**
 * The §3 rollup-style discovery query: still-pending help requests whose holding
 * message hasn't fired (holding_sent_at IS NULL) and that were posted before the
 * cutoff (now − delay). Selects ids ONLY — no question text or PII crosses the
 * tenant boundary. `minutes` is a validated finite number (holdingDelayMinutes),
 * so `interval '1 minute' * ${minutes}` interpolates a numeric literal only.
 */
function discoverySql(minutes: number, limit: number): string {
  return `
    select h.tenant_id::text       as tenant_id,
           h.id::text              as request_id,
           h.conversation_id::text as conversation_id
      from telegram_help_requests h
     where h.status = 'pending'
       and h.holding_sent_at is null
       and h.created_at < now() - (interval '1 minute' * ${minutes})
     order by h.created_at asc
     limit ${limit}
  `;
}

/** Dependencies — all injectable so the sweep is unit-testable with a fake bot. */
export interface HoldingSweepDeps {
  /** Cross-tenant discovery read (default: the BYPASSRLS ops pool). */
  db?: HoldingSweepDb;
  /** Holding delay in minutes (default: env HELPCENTER_HOLDING_MIN or 3). */
  holdingMinutes?: number;
  /** Per-run row cap (default HELPCENTER_HOLDING_SWEEP_LIMIT). */
  limit?: number;
  /** Resolve a tenant's own Telegram bot client (default: @chaty/core). */
  resolveBotClient?: (tenantId: string) => Promise<TelegramBotClient | null>;
  /** Resolve a conversation's customer chat id (default: @chaty/core). */
  resolveCustomer?: (
    tenantId: string,
    conversationId: string,
  ) => Promise<{ externalUserId: string; name: string | null } | null>;
  /** Stamp holding_sent_at (default: @chaty/core markHoldingSent, withTenant). */
  markSent?: (tenantId: string, requestId: string) => Promise<void>;
  /** The holding message text (default HELPCENTER_HOLDING_MESSAGE). */
  message?: string;
}

export interface HoldingSweepResult {
  /** rows the discovery returned (candidates past the delay). */
  requestsFound: number;
  /** holding messages actually delivered + stamped this run. */
  sent: number;
  /** candidates skipped (no bot / no customer / send failed) — retried next tick. */
  skipped: number;
}

/**
 * Cross-tenant discovery → per-tenant holding send. For each due request: resolve
 * the tenant's bot + the conversation's customer (withTenant), deliver ONE holding
 * message, and stamp holding_sent_at ONLY on a confirmed send. Every request is
 * individually guarded — one failure never aborts the sweep.
 */
export async function runHelpcenterHoldingSweep(
  deps: HoldingSweepDeps = {},
): Promise<HoldingSweepResult> {
  const db = deps.db ?? dangerouslyCrossTenantDb();
  const minutes = deps.holdingMinutes ?? holdingDelayMinutes();
  const limit = deps.limit ?? HELPCENTER_HOLDING_SWEEP_LIMIT;
  const resolveBot = deps.resolveBotClient ?? resolveTenantTelegramBotClient;
  const resolveCustomer = deps.resolveCustomer ?? resolveConversationCustomer;
  const markSent = deps.markSent ?? markHoldingSent;
  const message = deps.message ?? HELPCENTER_HOLDING_MESSAGE;

  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids only.
  const result = await db.execute(discoverySql(minutes, limit));

  let sent = 0;
  let skipped = 0;
  for (const raw of result.rows) {
    const row = holdingRowSchema.parse(raw);
    try {
      const bot = await resolveBot(row.tenant_id);
      if (!bot) {
        skipped++;
        continue; // no active telegram bot for this tenant → nothing to send through.
      }
      const customer = await resolveCustomer(row.tenant_id, row.conversation_id);
      if (!customer) {
        skipped++;
        continue; // conversation has no channel customer → nowhere to send.
      }
      const delivery = await bot.sendMessage(customer.externalUserId, message);
      if (!delivery.ok) {
        // Transient Bot API failure — leave holding_sent_at NULL so the next
        // tick retries; never stamp on a failed send.
        skipped++;
        continue;
      }
      await markSent(row.tenant_id, row.request_id);
      sent++;
    } catch (err) {
      // Best-effort: a single failing request must never abort the batch.
      skipped++;
      log.warn("helpcenter holding message failed for one request — continuing sweep", {
        queue: QUEUES.helpcenterHolding,
        tenantId: row.tenant_id,
        ...errorFields(err),
      });
    }
  }

  return { requestsFound: result.rows.length, sent, skipped };
}

export const helpcenterHoldingQueue = defineQueue({
  name: QUEUES.helpcenterHolding,
  payload: helpcenterHoldingPayloadSchema,
  // Serial + singleton: the holding sweep must never race itself (double-send).
  concurrency: 1,
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("helpcenter holding sweep started", {
      queue: QUEUES.helpcenterHolding,
      jobId: job.id,
      trigger: payload.trigger,
    });
    const result = await runHelpcenterHoldingSweep();
    log.info("helpcenter holding sweep complete (SPEC §11.1/§11.4)", {
      queue: QUEUES.helpcenterHolding,
      jobId: job.id,
      trigger: payload.trigger,
      ...result,
    });
  },
});

/**
 * Manual trigger (alongside the ~60s cron): run the holding sweep now. Returns the
 * job id, or null when the singleton policy suppressed a duplicate because a run is
 * already queued or active.
 */
export async function enqueueHelpcenterHolding(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.helpcenterHolding, {
    trigger: "manual",
  } satisfies HelpcenterHoldingPayload);
}
