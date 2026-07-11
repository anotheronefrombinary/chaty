/**
 * analysis queue — SPEC §11.4: idle-conversation analysis. A cheap model
 * summarizes each finished conversation (summary + intent + sentiment +
 * grounded products) so the owner dashboard can show "top questions", "leads
 * captured", and "unhappy conversations".
 *
 * COST (§5.4/§14.2): the inference rides the INTERNAL LiteLLM key (the platform's
 * own dime), never the tenant's virtual key, and NEVER deducts a credit — the
 * per-conversation work runs inside withTenant on the RLS-bound app role, but
 * the model call itself is platform-side. Under MODEL_PROVIDER=mock the whole
 * path is deterministic (the scripted mock cannot emit analysis JSON, so the
 * analyzer returns the same code-only heuristic that is also the real path's
 * parse-failure fallback).
 *
 * Two shapes on this queue (jobs/types.ts, same idiom as ingest):
 *  - { tenantId, conversationId } — analyze one conversation (analyzeConversation).
 *  - { trigger: "sweep" }         — the scheduled discovery marker: find idle
 *    conversations with new messages since analyzed_at and fan out one job each.
 *    Discovery is the documented §3 rollup-style BYPASSRLS exception — it reads
 *    (tenant_id, conversation_id) pairs ONLY, no content/PII; the per-tenant
 *    analysis then runs through withTenant like every other job.
 */
import { getModelEnvConfig } from "@chaty/agent";
import {
  ANALYSIS_SYSTEM,
  MEMORY_SYSTEM,
  analyzeConversation,
  buildMemoryPrompt,
  buildTranscript,
  heuristicAnalyze,
  heuristicMemorySummary,
  parseAnalysisResult,
  parseMemoryResult,
  type AnalysisMessage,
  type ConversationAnalyzer,
  type MemorySummarizer,
  type MemorySummaryInput,
} from "@chaty/core";
import { dangerouslyCrossTenantDb } from "@chaty/db";
import { z } from "zod";
import { errorFields, log } from "../log.js";
import { defineQueue } from "./define.js";
import { QUEUES, analysisPayloadSchema, type AnalysisConversationPayload } from "./types.js";

/** SPEC §11.4 "idle ~10 minutes". */
export const ANALYSIS_IDLE_MINUTES = 10;

/** Cap per sweep run so a huge backlog drains over several 5-minute ticks. */
export const ANALYSIS_SWEEP_LIMIT = 500;

/** Every 5 minutes — tight enough that a conversation is analyzed soon after it goes idle. */
export const ANALYSIS_SWEEP_CRON = "*/5 * * * *";

// ---------------------------------------------------------------------------
// Model-backed analyzer (lives here, not in @chaty/core: core cannot depend on
// @chaty/agent — that would be a circular dependency).
//
// The cheap call goes straight to the LiteLLM proxy's OpenAI-compatible
// /v1/chat/completions with the INTERNAL master key (platform cost, 0 credits —
// §5.4/§14.2), never a tenant key. A dependency-free `fetch` client (the same
// credential-gated, injectable pattern as the §11.3 Telegram/Sheets notifiers)
// keeps the worker off the `ai` SDK, which is not in its dependency closure, and
// keeps the whole path unit-testable with a fake fetch and no live key.
// ---------------------------------------------------------------------------

/** The subset of `fetch` this module uses — injectable so tests need no network. */
export type AnalysisFetch = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface ModelAnalyzerOptions {
  /** Env source (default process.env) — injectable for tests. */
  env?: Record<string, string | undefined>;
  /** Test seam — a fake fetch. Production omits it (uses global fetch). */
  fetchImpl?: AnalysisFetch;
}

interface CompletionRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  user: string;
}

/** One OpenAI-compatible chat completion against the LiteLLM proxy. Returns the raw text. */
async function litellmComplete(fetchImpl: AnalysisFetch, req: CompletionRequest): Promise<string> {
  const url = `${req.baseUrl.replace(/\/+$/, "")}/v1/chat/completions`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${req.apiKey}` },
    body: JSON.stringify({
      model: req.model,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.user },
      ],
      // §16.7 low-temperature decoding; the label must be stable.
      temperature: 0,
    }),
  });
  if (!res.ok) throw new Error(`litellm analysis completion failed: HTTP ${res.status}`);
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = json.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("litellm analysis completion: missing message content");
  return content;
}

/**
 * Build the SPEC §11.4 analyzer. Under MODEL_PROVIDER=mock it is the
 * deterministic heuristic (no model call — the scripted mock cannot emit
 * analysis JSON). Under litellm it is ONE cheap completion on the INTERNAL
 * master key, parsed strictly, with the heuristic as the parse/failure/
 * missing-credential fallback. Never throws.
 */
export function createModelAnalyzer(options: ModelAnalyzerOptions = {}): ConversationAnalyzer {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as AnalysisFetch);
  return {
    async analyze({ messages }: { messages: AnalysisMessage[] }) {
      const fallback = heuristicAnalyze(messages);
      let config: ReturnType<typeof getModelEnvConfig>;
      try {
        config = getModelEnvConfig(env);
      } catch {
        return fallback; // misconfigured env — never break the sweep
      }
      if (config.provider === "mock") return fallback;
      // Credential-gated (§5.4): the analysis rides the internal master key.
      if (!config.baseUrl || !config.masterKey) {
        log.warn("analysis: LITELLM_BASE_URL/LITELLM_MASTER_KEY unset — deterministic fallback", {
          queue: QUEUES.analysis,
        });
        return fallback;
      }
      try {
        const text = await litellmComplete(fetchImpl, {
          baseUrl: config.baseUrl,
          apiKey: config.masterKey,
          model: config.defaultModelId,
          system: ANALYSIS_SYSTEM,
          user: buildTranscript(messages),
        });
        return parseAnalysisResult(text, fallback);
      } catch (err) {
        log.warn("analysis model call failed — using deterministic fallback (SPEC §11.4)", {
          queue: QUEUES.analysis,
          ...errorFields(err),
        });
        return fallback;
      }
    },
  };
}

let analyzer: ConversationAnalyzer | null = null;
function getAnalyzer(): ConversationAnalyzer {
  return (analyzer ??= createModelAnalyzer());
}

/**
 * Build the SPEC §14.3 returning-customer memory summarizer. Same credential-
 * gated, injectable belt as createModelAnalyzer: under MODEL_PROVIDER=mock (or a
 * missing internal key) it is the deterministic heuristic fold; under litellm it
 * is ONE cheap completion on the INTERNAL master key (platform cost, 0 credits —
 * §5.4/§14.2), parsed + clamped to ≤150 tokens, with the heuristic as the
 * parse/failure fallback. Never throws — a failure leaves memory unchanged.
 */
export function createModelMemorySummarizer(options: ModelAnalyzerOptions = {}): MemorySummarizer {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as AnalysisFetch);
  return {
    async summarize(input: MemorySummaryInput) {
      const fallback = heuristicMemorySummary(input);
      let config: ReturnType<typeof getModelEnvConfig>;
      try {
        config = getModelEnvConfig(env);
      } catch {
        return fallback;
      }
      if (config.provider === "mock") return fallback;
      if (!config.baseUrl || !config.masterKey) {
        log.warn("memory: LITELLM_BASE_URL/LITELLM_MASTER_KEY unset — deterministic fallback", {
          queue: QUEUES.analysis,
        });
        return fallback;
      }
      try {
        const text = await litellmComplete(fetchImpl, {
          baseUrl: config.baseUrl,
          apiKey: config.masterKey,
          model: config.defaultModelId,
          system: MEMORY_SYSTEM,
          user: buildMemoryPrompt(input),
        });
        return parseMemoryResult(text, fallback);
      } catch (err) {
        log.warn("memory model call failed — using deterministic fallback (SPEC §14.3)", {
          queue: QUEUES.analysis,
          ...errorFields(err),
        });
        return fallback;
      }
    },
  };
}

let memorySummarizer: MemorySummarizer | null = null;
function getMemorySummarizer(): MemorySummarizer {
  return (memorySummarizer ??= createModelMemorySummarizer());
}

// ---------------------------------------------------------------------------
// Sweep: cross-tenant discovery → per-conversation fan-out
// ---------------------------------------------------------------------------

/** How the sweep fan-out enqueues per-conversation jobs (injected on boot; a spy in tests). */
export type EnqueueAnalysisJob = (payload: AnalysisConversationPayload) => Promise<string | null>;

let enqueueAnalysisJob: EnqueueAnalysisJob | null = null;

export function setAnalysisEnqueuer(enqueue: EnqueueAnalysisJob): void {
  enqueueAnalysisJob = enqueue;
}

const sweepRowSchema = z.strictObject({
  tenant_id: z.uuid(),
  conversation_id: z.uuid(),
});

/** Minimal cross-tenant read surface — injectable so tests need no ops role. */
export interface AnalysisSweepDb {
  execute(query: string): Promise<{ rows: unknown[] }>;
}

export interface AnalysisSweepResult {
  conversationsFound: number;
  enqueued: number;
}

/**
 * The §3 rollup-style discovery query: conversations (a) not playground, (b)
 * idle for ANALYSIS_IDLE_MINUTES (no message newer than the cutoff), and (c) with
 * new messages since the analysis watermark (analyzed_at) — i.e. never analyzed,
 * or a message arrived after the last analysis. Selects (tenant_id,
 * conversation_id) ONLY: no content or PII column crosses the tenant boundary.
 *
 * Reads the denormalized conversations.last_message_at cursor (maintained on
 * every message insert) instead of aggregating max(messages.created_at) per
 * conversation. That turns the sweep from a full conversations scan + a
 * per-conversation messages aggregate (O(all conversations × their messages),
 * every 5 minutes) into a single index range scan on conversations_idle_sweep_idx
 * (partial on last_message_at WHERE channel <> 'playground'), which serves both
 * the `<= cutoff` predicate and the `asc` ordering directly. A conversation with
 * no message yet has last_message_at NULL and is skipped by the range predicate —
 * the same "nothing to analyze" outcome the old `n > 0` guard produced.
 */
const DISCOVERY_SQL = `
  select c.tenant_id::text as tenant_id,
         c.id::text        as conversation_id
    from conversations c
   where c.channel <> 'playground'
     and c.last_message_at <= now() - interval '${ANALYSIS_IDLE_MINUTES} minutes'
     and (c.analyzed_at is null or c.analyzed_at < c.last_message_at)
   order by c.last_message_at asc
   limit ${ANALYSIS_SWEEP_LIMIT}
`;

/**
 * Fan out the idle-analysis sweep: every idle conversation with new messages
 * gets one ordinary { tenantId, conversationId } analysis job.
 */
export async function runAnalysisSweep(
  enqueue: EnqueueAnalysisJob,
  db: AnalysisSweepDb = dangerouslyCrossTenantDb(),
): Promise<AnalysisSweepResult> {
  // ROLE NOTE (SPEC §3 item 3): genuinely cross-tenant discovery — ids only.
  const result = await db.execute(DISCOVERY_SQL);

  let enqueued = 0;
  for (const raw of result.rows) {
    const row = sweepRowSchema.parse(raw);
    await enqueue({ tenantId: row.tenant_id, conversationId: row.conversation_id });
    enqueued++;
  }
  return { conversationsFound: result.rows.length, enqueued };
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export const analysisQueue = defineQueue({
  name: QUEUES.analysis,
  payload: analysisPayloadSchema,
  // SPEC §14.5 per-queue concurrency.
  concurrency: 4,
  process: async (payload, job) => {
    if ("trigger" in payload) {
      const enqueue = enqueueAnalysisJob;
      if (enqueue === null) {
        // Boot wiring bug — retry/dead-letter keeps it loudly visible.
        throw new Error(
          "analysis sweep job ran before setAnalysisEnqueuer() — src/index.ts must wire the boss instance on boot",
        );
      }
      const result = await runAnalysisSweep(enqueue);
      log.info("idle-conversation analysis sweep complete (SPEC §11.4)", {
        queue: QUEUES.analysis,
        jobId: job.id,
        ...result,
      });
      return;
    }

    const outcome = await analyzeConversation(
      payload.tenantId,
      payload.conversationId,
      { analyzer: getAnalyzer(), memorySummarizer: getMemorySummarizer() },
    );
    log.info("conversation analysis job done", {
      queue: QUEUES.analysis,
      jobId: job.id,
      tenantId: payload.tenantId,
      conversationId: payload.conversationId,
      status: outcome.status,
      ...(outcome.analysis
        ? { intent: outcome.analysis.intent, sentiment: outcome.analysis.sentiment }
        : {}),
    });
  },
});
