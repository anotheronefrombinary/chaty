/**
 * analyzeConversation — the SPEC §11.4 idle-conversation analysis unit of work.
 *
 * Called by the worker's analysis queue (once a conversation has been idle
 * ~10 min). Runs entirely on the RLS-bound app role through withTenant; the
 * inference itself is the PLATFORM's cost (the injected analyzer rides the
 * internal LiteLLM key, §5.4), never a credit deduction and never the tenant
 * key.
 *
 * Idempotent and cheap-to-skip:
 *  - skipped_missing    — conversation gone (deleted / another tenant → RLS-invisible);
 *  - skipped_playground — channel = 'playground' (§14.2 — internal test traffic);
 *  - skipped_empty      — no customer/assistant content to summarize;
 *  - skipped_unchanged  — already analyzed and NO message newer than the
 *    analysis watermark (analyzed_at). Re-running on an unchanged thread is a
 *    no-op; a new customer message advances the watermark and re-arms it.
 *
 * The model call happens BETWEEN two short withTenant transactions — never
 * inside one — so a pooled connection is not held open for model latency
 * (iron rule 2: wrap each *unit* of DB work).
 *
 * Grounding (§16 truth boundary): the model produces only { summary, intent,
 * sentiment }. products_mentioned is derived in CODE by matching the tenant's
 * REAL catalog names against the transcript, so a hallucinated product can
 * never mint a fake product_id.
 */
import { withTenant } from "@chaty/db";
import { drizzleOperators } from "../products/operators";
import { heuristicAnalyzer } from "./heuristic";
import {
  MAX_PRODUCTS_MENTIONED,
  MIN_PRODUCT_NAME_LEN,
  type AnalysisMessage,
  type AnalysisOutcome,
  type ConversationAnalyzer,
  type ProductMention,
  type StoredAnalysis,
} from "./types";

export interface AnalyzeConversationOptions {
  /** Injected analyzer (worker supplies a model-backed one); defaults to the deterministic heuristic. */
  analyzer?: ConversationAnalyzer;
}

type ConversationRow = {
  channel: string;
  analyzed_at: Date | null;
};

type MessageRow = {
  role: string;
  content: string | null;
  created_at: Date;
};

/**
 * Analyze one conversation and store { summary, intent, sentiment,
 * products_mentioned } on it. Returns an outcome describing whether (and why
 * not) it wrote.
 */
export async function analyzeConversation(
  tenantId: string,
  conversationId: string,
  options: AnalyzeConversationOptions = {},
): Promise<AnalysisOutcome> {
  const analyzer = options.analyzer ?? heuristicAnalyzer;
  const { sql } = drizzleOperators();

  // ── tx1: read + decide + grounded product match ──────────────────────────
  const plan = await withTenant(tenantId, async (tx): Promise<
    | { skip: AnalysisOutcome }
    | {
        messages: AnalysisMessage[];
        latestMessageAt: Date;
        products: ProductMention[];
      }
  > => {
    const convoRes = await tx.execute<ConversationRow>(sql`
      select channel, analyzed_at
        from conversations
       where id = ${conversationId} and tenant_id = ${tenantId}
       limit 1`);
    const convo = convoRes.rows[0];
    if (!convo) return { skip: { status: "skipped_missing" } };
    if (convo.channel === "playground") return { skip: { status: "skipped_playground" } };

    // All real (non-playground) customer/assistant turns, oldest→newest. Only
    // user/assistant rows are ever persisted (conversation.ts), so their newest
    // created_at IS the conversation's last-activity watermark.
    const msgRes = await tx.execute<MessageRow>(sql`
      select role, content, created_at
        from messages
       where tenant_id = ${tenantId}
         and conversation_id = ${conversationId}
         and is_playground = false
         and role in ('user', 'assistant')
       order by created_at asc, seq asc`);
    // Only content-bearing turns count — both for the transcript AND for the
    // watermark, so analyzed_at lines up exactly with the sweep's discovery
    // predicate (which also considers content-bearing messages).
    const contentRows = msgRes.rows.filter(
      (r): r is MessageRow & { content: string } =>
        typeof r.content === "string" && r.content.trim() !== "",
    );
    if (contentRows.length === 0) return { skip: { status: "skipped_empty" } };

    const latestMessageAt = new Date(contentRows[contentRows.length - 1]!.created_at);
    const analyzedAt = convo.analyzed_at ? new Date(convo.analyzed_at) : null;
    if (analyzedAt && latestMessageAt.getTime() <= analyzedAt.getTime()) {
      return { skip: { status: "skipped_unchanged" } };
    }

    const messages: AnalysisMessage[] = contentRows.map((r) => ({
      role: r.role === "assistant" ? "assistant" : "user",
      content: r.content,
    }));

    // Grounded products_mentioned: tenant catalog names that literally appear in
    // the transcript. Real ids only — never the model's word (§16.1/§11.3).
    const transcriptText = messages.map((m) => m.content).join(" \n ");
    const prodRes = await tx.execute<{ product_id: string; name: string }>(sql`
      select id::text as product_id, name
        from products
       where tenant_id = ${tenantId}
         and active = true
         and char_length(name) >= ${MIN_PRODUCT_NAME_LEN}
         and position(lower(name) in lower(${transcriptText})) > 0
       order by char_length(name) desc, name asc
       limit ${MAX_PRODUCTS_MENTIONED}`);
    const products: ProductMention[] = prodRes.rows.map((r) => ({
      productId: r.product_id,
      name: r.name,
    }));

    return { messages, latestMessageAt, products };
  });

  if ("skip" in plan) return plan.skip;

  // ── model call (platform key, no credits) — OUTSIDE any transaction ───────
  const fields = await analyzer.analyze({ messages: plan.messages });
  const analysis: StoredAnalysis = {
    summary: fields.summary,
    intent: fields.intent,
    sentiment: fields.sentiment,
    productsMentioned: plan.products,
  };

  // ── tx2: persist. Guard on the watermark so a concurrent runner that already
  // wrote a newer analysis is not clobbered by this one. ────────────────────
  await withTenant(tenantId, async (tx) => {
    await tx.execute(sql`
      update conversations
         set summary = ${analysis.summary},
             intent = ${analysis.intent},
             sentiment = ${analysis.sentiment},
             products_mentioned = ${JSON.stringify(analysis.productsMentioned)}::jsonb,
             analyzed_at = ${plan.latestMessageAt}
       where id = ${conversationId}
         and tenant_id = ${tenantId}
         and (analyzed_at is null or analyzed_at < ${plan.latestMessageAt})`);
  });

  return { status: "analyzed", analysis };
}
