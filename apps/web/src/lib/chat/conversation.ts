/**
 * Conversation binding + message persistence for the widget (SPEC §4, §11.4).
 *
 * The signed anon-token's claim (anonId) owns its conversations: an existing
 * conversationId is honored ONLY when it belongs to this anon's end_user —
 * closing within-tenant IDOR. A foreign or unknown id resolves to `foreign`
 * (the handler maps that to 403). A 'closed' conversation is reopened as a fresh
 * one (SPEC §4: get/createConversation reopen closed convos as fresh). Every
 * unit of work opens its own withTenant transaction (iron rule 2).
 */
import { conversations, endUsers, messages, replyTraces, withTenant, type MessageAttachment, type TenantTx } from "@chaty/db";
import { bumpConversationLastMessage, drizzleOperators } from "@chaty/core";
import type { AgentHistoryMessage } from "@chaty/agent";
import { z } from "zod";

const uuidSchema = z.uuid();

export interface ResolvedConversation {
  id: string;
  status: string;
  endUserId: string | null;
  /** §5 the conversation's detected reply locale (null until the agent stamps one). */
  detectedLocale: string | null;
}

export type ResolveConversationResult =
  | { kind: "ok"; conversation: ResolvedConversation }
  | { kind: "foreign" };

/** Upsert the (tenant, anonId) end_user and return its id. */
async function ensureEndUserTx(tx: TenantTx, tenantId: string, anonId: string): Promise<string> {
  const [inserted] = await tx
    .insert(endUsers)
    .values({ tenantId, anonId })
    .onConflictDoNothing({ target: [endUsers.tenantId, endUsers.anonId] })
    .returning({ id: endUsers.id });
  if (inserted) return inserted.id;
  const found = await tx.query.endUsers.findFirst({
    columns: { id: true },
    where: (e, { and, eq }) => and(eq(e.tenantId, tenantId), eq(e.anonId, anonId)),
  });
  if (!found) {
    // Should be unreachable: the row exists (conflict) or was just inserted.
    throw new Error("ensureEndUser: end_user vanished between insert and select");
  }
  return found.id;
}

async function createConversationTx(
  tx: TenantTx,
  tenantId: string,
  endUserId: string,
): Promise<ResolvedConversation> {
  const [created] = await tx
    .insert(conversations)
    .values({ tenantId, endUserId, channel: "widget", status: "ai" })
    .returning({
      id: conversations.id,
      status: conversations.status,
      endUserId: conversations.endUserId,
      detectedLocale: conversations.detectedLocale,
    });
  if (!created) throw new Error("createConversation: INSERT returned no row");
  return created;
}

/**
 * Resolve the conversation for this turn. With no conversationId, create a fresh
 * one bound to the anon's end_user. With one, it must be owned by this anon
 * (else `foreign`); a closed one is reopened as fresh.
 */
export async function resolveConversation(
  tenantId: string,
  anonId: string,
  conversationId: string | undefined,
): Promise<ResolveConversationResult> {
  // Validate the id shape BEFORE querying — eq(id, <non-uuid>) would error in PG.
  if (conversationId !== undefined && !uuidSchema.safeParse(conversationId).success) {
    return { kind: "foreign" };
  }
  return withTenant(tenantId, async (tx) => {
    const endUserId = await ensureEndUserTx(tx, tenantId, anonId);

    if (conversationId === undefined) {
      return { kind: "ok", conversation: await createConversationTx(tx, tenantId, endUserId) };
    }

    const existing = await tx.query.conversations.findFirst({
      columns: { id: true, status: true, endUserId: true, detectedLocale: true },
      where: (c, { and, eq }) => and(eq(c.id, conversationId), eq(c.tenantId, tenantId)),
    });
    // Not found (or another tenant's — RLS makes it invisible) → foreign.
    if (!existing) return { kind: "foreign" };
    // Within-tenant IDOR: the id exists but belongs to a different visitor.
    if (existing.endUserId !== endUserId) return { kind: "foreign" };
    if (existing.status === "closed") {
      return { kind: "ok", conversation: await createConversationTx(tx, tenantId, endUserId) };
    }
    return { kind: "ok", conversation: existing };
  });
}

/**
 * Persist the customer's message and return its replay `seq` (for a NOTIFY wake).
 * §14.3: any image attachments ride the `attachments` jsonb (frozen shape
 * `{type:'image', url, mime, bytes}`); omitted → the column's default `[]`.
 */
export async function saveUserMessage(
  tenantId: string,
  conversationId: string,
  content: string,
  attachments?: readonly MessageAttachment[],
): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx
      .insert(messages)
      .values({
        tenantId,
        conversationId,
        role: "user",
        content,
        ...(attachments && attachments.length > 0 ? { attachments: attachments as MessageAttachment[] } : {}),
      })
      .returning({ seq: messages.seq });
    await bumpConversationLastMessage(tx, tenantId, conversationId);
    return Number(row?.seq ?? 0);
  });
}

/**
 * A previewed-but-unconfirmed order (§11.3), persisted alongside the assistant
 * reply so the NEXT turn's run loop can re-surface the confirmation_token (the
 * §4 history window strips tool results). Storage is the message `tool_calls`
 * jsonb (no schema change): when present the row holds the object shape
 * `{ toolCalls, pendingOrder }`, which the transcript normalizer already reads.
 */
export interface PendingOrderRecord {
  token: string;
  summary: string;
  expiresAt: number;
}

/**
 * §14.7 per-reply GROUNDING TRACE, persisted alongside the assistant message so
 * "the AI gave a wrong price last Tuesday" is debuggable in the admin transcript
 * — the retrieval, tool outputs, guard verdict, and model that produced THIS
 * reply. Written to the reply_traces child table (never messages, which is the
 * hot inbox/metrics table). Omitted → no trace row (e.g. a channel path whose
 * save is owned by core, or a turn we chose not to trace).
 */
export interface ReplyTraceInput {
  /** debug.retrievedChunks — what §7.2 surfaced this turn (content truncated by the caller). */
  retrievedChunks: Array<{ content: string; title: string | null; url: string | null; score: number }>;
  /** debug.toolResults — every tool call's result (the price the tool actually returned). */
  toolResults: Array<{ toolName: string; output: unknown }>;
  /** debug.guard — {violated, regenerated, violations[]} on a factual turn; null on smalltalk. */
  guard?: { violated: boolean; regenerated: boolean; violations: Array<{ violation: string; detail: string }> } | null;
  /** debug.model widened with rewrittenQuery / smalltalk / usage (jsonb — no migration to widen). */
  model: Record<string, unknown>;
}

export interface AssistantMessageInput {
  replyId: string;
  text: string;
  toolCalls?: unknown;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /**
   * Estimated per-reply cost as a numeric(10,6) USD string (§5.4/§14.7). The
   * granular source for the anomaly alarm's live day + the p95; nightly leg-2
   * reconciles the daily rollup against true LiteLLM spend. Omit → cost_usd NULL
   * (unpriced).
   */
  costUsd?: string | undefined;
  /** A preview_order result from THIS turn awaiting confirmation next turn. */
  pendingOrder?: PendingOrderRecord;
  /** §14.7 grounding trace for this reply (persisted to reply_traces). */
  trace?: ReplyTraceInput;
  /**
   * §5: the reply-language tag to stamp onto conversations.detected_locale. Set
   * by the handler ONLY when the run detected a locale that differs from the
   * conversation's current one — a belt write in the same tx as the reply, no
   * second read query.
   */
  detectedLocale?: string | undefined;
}

/**
 * Persist the vetted assistant reply. The message id IS the reservation replyId
 * (= the -1 ai_reply ledger ref), tying the reply to its charge (§4). Persisted
 * the instant runAgent resolves, before the client stream — so the charge stands
 * even if the tab closes mid-replay.
 */
export async function saveAssistantMessage(
  tenantId: string,
  conversationId: string,
  input: AssistantMessageInput,
): Promise<void> {
  // Fold a pending order into the tool_calls jsonb (object shape) so it rides the
  // existing column; otherwise keep the bare array shape the widget path uses.
  const toolCallsValue =
    input.pendingOrder !== undefined
      ? { toolCalls: input.toolCalls ?? [], pendingOrder: input.pendingOrder }
      : input.toolCalls;
  // apps/web does not declare drizzle-orm directly — source `sql` from @chaty/core's
  // operator bag (the house pattern, e.g. inbox/db.ts) for the trace upsert below.
  const { sql, and, eq } = drizzleOperators();

  await withTenant(tenantId, async (tx) => {
    await tx.insert(messages).values({
      tenantId,
      conversationId,
      id: input.replyId,
      role: "assistant",
      content: input.text,
      ...(toolCallsValue !== undefined ? { toolCalls: toolCallsValue } : {}),
      ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
      ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
      ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
    });
    // §14.7 grounding trace — same tx as the message so the two never diverge.
    // Upsert ON CONFLICT (message_id): a retried persist re-writes rather than
    // duplicating (message_id is UNIQUE). RLS WITH CHECK passes because we are
    // inside withTenant(tenantId) (iron rule 2).
    if (input.trace) {
      await tx
        .insert(replyTraces)
        .values({
          tenantId,
          messageId: input.replyId,
          retrievedChunks: input.trace.retrievedChunks,
          toolResults: input.trace.toolResults,
          guard: input.trace.guard ?? null,
          model: input.trace.model,
        })
        .onConflictDoUpdate({
          target: replyTraces.messageId,
          set: {
            retrievedChunks: sql`excluded.retrieved_chunks`,
            toolResults: sql`excluded.tool_results`,
            guard: sql`excluded.guard`,
            model: sql`excluded.model`,
          },
        });
    }
    // §5: belt stamp of the detected reply locale (only when the handler passed
    // a changed value) — same tx as the reply, no extra read.
    if (input.detectedLocale) {
      await tx
        .update(conversations)
        .set({ detectedLocale: input.detectedLocale })
        .where(and(eq(conversations.id, conversationId), eq(conversations.tenantId, tenantId)));
    }
    await bumpConversationLastMessage(tx, tenantId, conversationId);
  });
}

/**
 * The still-valid pending order (if any) from the most recent assistant message —
 * the §11.3 cross-turn bridge. Returns undefined when the last assistant turn did
 * not preview an order, or when the preview has already expired. A consumed
 * preview is naturally not returned: once create_order runs, the following
 * assistant message carries no `pendingOrder`, so it stops being surfaced.
 */
export async function getPendingOrder(
  tenantId: string,
  conversationId: string,
): Promise<PendingOrderRecord | undefined> {
  const row = await withTenant(tenantId, async (tx) =>
    tx.query.messages.findFirst({
      columns: { toolCalls: true },
      where: (m, { and, eq }) =>
        and(
          eq(m.tenantId, tenantId),
          eq(m.conversationId, conversationId),
          eq(m.role, "assistant"),
        ),
      orderBy: (m, { desc }) => [desc(m.seq)],
    }),
  );
  const raw = row?.toolCalls;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = (raw as { pendingOrder?: unknown }).pendingOrder;
  if (!p || typeof p !== "object") return undefined;
  const rec = p as Record<string, unknown>;
  if (
    typeof rec.token !== "string" ||
    typeof rec.summary !== "string" ||
    typeof rec.expiresAt !== "number"
  ) {
    return undefined;
  }
  if (rec.expiresAt <= Math.floor(Date.now() / 1000)) return undefined;
  return { token: rec.token, summary: rec.summary, expiresAt: rec.expiresAt };
}

/** Prior user/assistant turns, oldest→newest, capped — the agent's history window. */
export async function getRecentHistory(
  tenantId: string,
  conversationId: string,
  limit = 12,
): Promise<AgentHistoryMessage[]> {
  const rows = await withTenant(tenantId, async (tx) =>
    tx.query.messages.findMany({
      columns: { role: true, content: true },
      where: (m, { and, eq, inArray }) =>
        and(
          eq(m.tenantId, tenantId),
          eq(m.conversationId, conversationId),
          inArray(m.role, ["user", "assistant"]),
        ),
      orderBy: (m, { desc }) => [desc(m.createdAt)],
      limit,
    }),
  );
  return rows
    .reverse()
    .filter((r): r is { role: string; content: string } => typeof r.content === "string" && r.content !== "")
    .map((r) => ({ role: r.role === "assistant" ? "assistant" : "user", content: r.content }));
}

/** Last N lines (oldest→newest) as "role: content" — the §14.4 handoff preview. */
export async function getLastLines(
  tenantId: string,
  conversationId: string,
  count = 3,
): Promise<string[]> {
  const rows = await withTenant(tenantId, async (tx) =>
    tx.query.messages.findMany({
      columns: { role: true, content: true },
      where: (m, { and, eq, inArray }) =>
        and(
          eq(m.tenantId, tenantId),
          eq(m.conversationId, conversationId),
          inArray(m.role, ["user", "assistant"]),
        ),
      orderBy: (m, { desc }) => [desc(m.createdAt)],
      limit: count,
    }),
  );
  return rows
    .reverse()
    .filter((r): r is { role: string; content: string } => typeof r.content === "string" && r.content !== "")
    .map((r) => `${r.role === "assistant" ? "assistant" : "customer"}: ${r.content}`);
}
