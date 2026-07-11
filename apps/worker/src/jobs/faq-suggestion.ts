/**
 * faq_suggestion queue — SPEC §16.6: the nightly FAQ-flywheel sweep.
 *
 * "I don't know" is a flywheel: every honest miss (search_knowledge returned
 * found:false, or the agent offered a handoff for an answer it did not have) is
 * a knowledge gap. This job turns the RECURRING ones into durable, one-click-
 * approvable FAQ drafts so the owner — never the model — can teach the agent the
 * answer, and the agent measurably improves week over week.
 *
 * Self-contained (same shape as allowance/rollup — no fan-out enqueuer to wire):
 * @chaty/core draftFaqSuggestionsDue() DISCOVERS recently-active tenants (ids
 * only — the §3 rollup-style cross-tenant read, no content/PII), then for each,
 * inside its own withTenant(), clusters the gap misses (playground excluded,
 * §14.2) and upserts one pending draft per cluster. Idempotent via the upsert on
 * the normalized question, so a nightly run only refreshes counts.
 *
 * NO model call: the docs don't answer these questions by definition, so any
 * generated answer would be an ungrounded guess (§16.1). The draft presents the
 * QUESTION; the owner writes the answer at approval time (→ a `faq` document).
 *
 * A DEDICATED queue (concurrency 1, singleton) keeps the sweep off the
 * analysis/rollup/sync lanes; an ad-hoc manual run queues behind the scheduled
 * one instead of racing it.
 */
import { draftFaqSuggestionsDue } from "@chaty/core";
import type { PgBoss } from "pg-boss";
import { log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, faqSuggestionPayloadSchema, type FaqSuggestionPayload } from "./types.js";

/**
 * Nightly at 03:45 UTC — after the 03:00 rollup and clear of the 02:30 sync /
 * 04:00 re-crawl, so the flywheel reads a settled day of conversations.
 */
export const FAQ_SUGGESTION_CRON = "45 3 * * *";

export const faqSuggestionQueue = defineQueue({
  name: QUEUES.faqSuggestion,
  payload: faqSuggestionPayloadSchema,
  // Serial: the sweep loops tenants; one run at a time is plenty.
  concurrency: 1,
  // Singleton (like rollup/allowance): at most one sweep active cluster-wide, so
  // an overlapping manual trigger queues behind the scheduled run.
  queueOptions: { policy: "singleton" },
  process: async (payload, job) => {
    log.info("FAQ-flywheel sweep started (SPEC §16.6)", {
      queue: QUEUES.faqSuggestion,
      jobId: job.id,
      trigger: payload.trigger,
    });
    const result = await draftFaqSuggestionsDue();
    log.info("FAQ-flywheel sweep complete", {
      queue: QUEUES.faqSuggestion,
      jobId: job.id,
      trigger: payload.trigger,
      tenantsProcessed: result.tenantsProcessed,
      draftsUpserted: result.draftsUpserted,
    });
  },
});

/**
 * Manual trigger (alongside the nightly cron): draft any due FAQ suggestions
 * right now — e.g. after seeding conversations in a pilot. Idempotent via the
 * per-question upsert. Returns the job id, or null when the singleton policy
 * suppressed a duplicate because a run is already queued or active.
 */
export async function enqueueFaqSuggestionSweep(boss: PgBoss): Promise<string | null> {
  return boss.send(QUEUES.faqSuggestion, { trigger: "manual" } satisfies FaqSuggestionPayload);
}
