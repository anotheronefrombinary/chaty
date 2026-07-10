/**
 * GET /api/admin/conversations/insights — knowledge-gap "unanswered questions"
 * for the Overview (SPEC §15.2 "unanswered questions", §16.6 "I don't know is a
 * flywheel").
 *
 * A miss is a customer question whose immediately-following assistant reply
 * punted: it either matches the not-sure / handoff-offer lexicon (§16.4/§16.6
 * fallback wording) or its turn invoked the human-handoff tool. We surface the
 * customer questions behind those punts, grouped and counted — the list the
 * owner works down to close gaps.
 *
 * v1 is a deliberately simple grouping (§10 "a real query, even if simple"):
 * exact normalized-text clustering, no embeddings. Playground turns
 * (is_playground = true, §14.2) are excluded. requireTenant → withTenant (RLS +
 * belt-and-suspenders tenant_id predicate).
 */
import { drizzleOperators } from "@chaty/core";
import { withTenant } from "@chaty/db";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { toIso, withRouteErrors } from "../_lib";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(8),
});

export interface UnansweredQuestion {
  question: string;
  count: number;
  /** The most recent conversation where this gap showed up (deep-link target). */
  lastConversationId: string | null;
  lastAt: string | null;
}

export interface ConversationInsightsResponse {
  unanswered: UnansweredQuestion[];
}

interface GapRow {
  question: string;
  count: number | string;
  last_conversation_id: string | null;
  last_at: string | Date | null;
}

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { limit } = querySchema.parse({
      limit: request.nextUrl.searchParams.get("limit") ?? undefined,
    });

    const { sql } = drizzleOperators();
    const tid = tenant.id;

    const rows = await withTenant(tid, async (tx) => {
      // A "miss" assistant reply: fallback wording OR a handoff tool call.
      // `a` is the FIRST assistant reply after user message `u` (min seq > u.seq).
      const res = await tx.execute(sql`
        select
          lower(trim(u.content)) as question,
          count(*)::int as count,
          (array_agg(u.conversation_id order by u.seq desc))[1] as last_conversation_id,
          max(u.created_at) as last_at
        from messages u
        where u.tenant_id = ${tid}
          and u.role = 'user'
          and u.is_playground = false
          and u.content is not null
          and length(trim(u.content)) > 0
          and exists (
            select 1
            from messages a
            where a.conversation_id = u.conversation_id
              and a.tenant_id = ${tid}
              and a.role = 'assistant'
              and a.seq = (
                select min(a2.seq) from messages a2
                where a2.conversation_id = u.conversation_id
                  and a2.tenant_id = ${tid}
                  and a2.role = 'assistant'
                  and a2.seq > u.seq
              )
              and (
                a.content ilike '%not sure%'
                or a.content ilike '%don''t have%'
                or a.content ilike '%do not have%'
                or a.content ilike '%don''t know%'
                or a.content ilike '%do not know%'
                or a.content ilike '%couldn''t find%'
                or a.content ilike '%could not find%'
                or a.content ilike '%connect you%'
                or a.content ilike '%connect with%'
                or a.content ilike '%with the team%'
                or a.content ilike '%with a human%'
                or a.content ilike '%speak to a%'
                or a.content ilike '%reach out to%'
                or a.tool_calls::text ilike '%human_handoff%'
              )
          )
        group by lower(trim(u.content))
        order by count desc, last_at desc
        limit ${limit}`);
      return res.rows as unknown as GapRow[];
    });

    const unanswered: UnansweredQuestion[] = rows.map((r) => ({
      question: r.question,
      count: Number(r.count ?? 0),
      lastConversationId: r.last_conversation_id,
      lastAt: toIso(r.last_at),
    }));

    const body: ConversationInsightsResponse = { unanswered };
    return NextResponse.json(body);
  });
}
