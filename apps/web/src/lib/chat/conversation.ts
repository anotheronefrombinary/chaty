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
import { conversations, endUsers, messages, withTenant, type MessageAttachment, type TenantTx } from "@chaty/db";
import type { AgentHistoryMessage } from "@chaty/agent";
import { z } from "zod";

const uuidSchema = z.uuid();

export interface ResolvedConversation {
  id: string;
  status: string;
  endUserId: string | null;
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
    .returning({ id: conversations.id, status: conversations.status, endUserId: conversations.endUserId });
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
      columns: { id: true, status: true, endUserId: true },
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

export interface AssistantMessageInput {
  replyId: string;
  text: string;
  toolCalls?: unknown;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  /** A preview_order result from THIS turn awaiting confirmation next turn. */
  pendingOrder?: PendingOrderRecord;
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
    });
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
