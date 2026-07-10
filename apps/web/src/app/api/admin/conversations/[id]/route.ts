/**
 * GET /api/admin/conversations/:id — one thread's full transcript + customer
 * sidebar (SPEC §15.2 Conversations).
 *
 * Returns:
 *   conversation : { id, status, channel, createdAt }
 *   customer     : { name, email, anonId, memorySummary, createdAt } | null
 *   handoffs     : [{ id, reason, contactEmail, contactPhone, createdAt, notifiedAt }]
 *   messages     : [{ id, role, content, toolCalls[], createdAt, seq }] (oldest→newest)
 *
 * Cross-tenant / unknown ids answer 404 uniformly — RLS makes a foreign row
 * read as nonexistent under the caller's GUC (SPEC §3 item 4). Every read runs
 * inside one withTenant transaction (iron rule 2) with a belt-and-suspenders
 * tenant_id predicate (iron rule 4).
 */
import { withTenant } from "@chaty/db";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { conversationNotFound, toIso, withRouteErrors } from "../_lib";

const uuidSchema = z.uuid();

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** A single tool invocation as rendered in the transcript. */
export interface TranscriptToolCall {
  toolName: string;
  input: unknown;
  /** Present only for playground-captured turns; widget turns omit results. */
  result?: unknown;
}

export interface TranscriptMessage {
  id: string;
  role: string;
  content: string | null;
  toolCalls: TranscriptToolCall[];
  createdAt: string | null;
  seq: number | null;
}

export interface ConversationDetailResponse {
  conversation: {
    id: string;
    status: string;
    channel: string;
    createdAt: string | null;
  };
  customer: {
    name: string | null;
    email: string | null;
    anonId: string | null;
    memorySummary: string | null;
    createdAt: string | null;
  } | null;
  handoffs: {
    id: string;
    reason: string | null;
    contactEmail: string | null;
    contactPhone: string | null;
    notifiedAt: string | null;
    createdAt: string | null;
  }[];
  messages: TranscriptMessage[];
}

/**
 * Normalize the persisted `tool_calls` jsonb into a flat call array. Two shapes
 * exist in the DB: the widget path stores the bare `[{toolName, input}]` array
 * (§4 saveAssistantMessage); the playground path stores
 * `{ toolCalls:[...], toolResults:[...] }` (§7.3). Anything else → [].
 */
function normalizeToolCalls(raw: unknown): TranscriptToolCall[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { toolCalls?: unknown }).toolCalls)
      ? ((raw as { toolCalls: unknown[] }).toolCalls)
      : [];
  const results =
    raw && typeof raw === "object" && Array.isArray((raw as { toolResults?: unknown }).toolResults)
      ? ((raw as { toolResults: unknown[] }).toolResults)
      : [];

  const out: TranscriptToolCall[] = [];
  list.forEach((entry, i) => {
    if (entry === null || typeof entry !== "object") return;
    const rec = entry as Record<string, unknown>;
    const toolName =
      typeof rec.toolName === "string"
        ? rec.toolName
        : typeof rec.name === "string"
          ? rec.name
          : "tool";
    const call: TranscriptToolCall = { toolName, input: rec.input ?? rec.args ?? null };
    // Pair a playground result by index when present.
    const res = results[i];
    if (res !== undefined) {
      const output =
        res && typeof res === "object" && "output" in (res as object)
          ? (res as { output: unknown }).output
          : res;
      call.result = output;
    }
    out.push(call);
  });
  return out;
}

export async function GET(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    // Validate the id shape BEFORE querying — eq(id, <non-uuid>) errors in PG.
    if (!uuidSchema.safeParse(id).success) return conversationNotFound();

    const tid = tenant.id;
    const detail = await withTenant(tid, async (tx) => {
      const conversation = await tx.query.conversations.findFirst({
        columns: {
          id: true,
          status: true,
          channel: true,
          endUserId: true,
          createdAt: true,
        },
        where: (c, { and, eq }) => and(eq(c.id, id), eq(c.tenantId, tid)),
      });
      // Not found OR another tenant's (RLS-invisible) → uniform 404.
      if (!conversation) return null;
      // Never expose the internal playground threads through this surface.
      if (conversation.channel === "playground") return null;

      const customer = conversation.endUserId
        ? await tx.query.endUsers.findFirst({
            columns: {
              name: true,
              email: true,
              anonId: true,
              memorySummary: true,
              createdAt: true,
            },
            where: (e, { and, eq }) =>
              and(eq(e.id, conversation.endUserId!), eq(e.tenantId, tid)),
          })
        : null;

      const handoffRows = await tx.query.handoffs.findMany({
        columns: {
          id: true,
          reason: true,
          contactEmail: true,
          contactPhone: true,
          notifiedAt: true,
          createdAt: true,
        },
        where: (h, { and, eq }) =>
          and(eq(h.conversationId, id), eq(h.tenantId, tid)),
        orderBy: (h, { asc }) => [asc(h.createdAt)],
      });

      const messageRows = await tx.query.messages.findMany({
        columns: {
          id: true,
          role: true,
          content: true,
          toolCalls: true,
          seq: true,
          createdAt: true,
        },
        where: (m, { and, eq }) =>
          and(eq(m.conversationId, id), eq(m.tenantId, tid)),
        orderBy: (m, { asc }) => [asc(m.seq)],
      });

      return { conversation, customer: customer ?? null, handoffRows, messageRows };
    });

    if (!detail) return conversationNotFound();

    const body: ConversationDetailResponse = {
      conversation: {
        id: detail.conversation.id,
        status: detail.conversation.status,
        channel: detail.conversation.channel,
        createdAt: toIso(detail.conversation.createdAt),
      },
      customer: detail.customer
        ? {
            name: detail.customer.name,
            email: detail.customer.email,
            anonId: detail.customer.anonId,
            memorySummary: detail.customer.memorySummary,
            createdAt: toIso(detail.customer.createdAt),
          }
        : null,
      handoffs: detail.handoffRows.map((h) => ({
        id: h.id,
        reason: h.reason,
        contactEmail: h.contactEmail,
        contactPhone: h.contactPhone,
        notifiedAt: toIso(h.notifiedAt),
        createdAt: toIso(h.createdAt),
      })),
      messages: detail.messageRows.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        toolCalls: normalizeToolCalls(m.toolCalls),
        createdAt: toIso(m.createdAt),
        seq: m.seq ?? null,
      })),
    };
    return NextResponse.json(body);
  });
}
