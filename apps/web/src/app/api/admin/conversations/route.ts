/**
 * GET /api/admin/conversations — the Conversations inbox list (SPEC §15.2).
 *
 * Query params:
 *   status   ai | human | handoff | closed        (omit / "all" → every status)
 *   search   free text — matches customer name/email or any message content
 *   unread   "true" → only threads awaiting a reply / needing attention
 *   page     1-based (default 1)
 *   pageSize 1..50 (default 20)
 *
 * Returns { items, total, page, pageSize }. Playground conversations
 * (channel = 'playground', §14.2) are excluded — this surface is real customer
 * traffic only.
 *
 * Thin per CLAUDE.md: requireTenant() → withTenant (RLS scopes every row to the
 * caller's tenant; a belt-and-suspenders `tenant_id = $` predicate rides every
 * subquery) → NextResponse.json.
 *
 * "unread" is a stateless heuristic in v1 (there is no per-admin read cursor in
 * the schema): a thread is unread when it is not closed AND either its status is
 * 'handoff' or the customer sent the last message (the agent/human owes a
 * reply). The client layers a per-browser "seen" store on top for the badge.
 */
import { drizzleOperators } from "@chaty/core";
import { withTenant } from "@chaty/db";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import {
  CONVERSATION_STATUSES,
  toIso,
  withRouteErrors,
} from "./_lib";

const querySchema = z.object({
  status: z.enum(CONVERSATION_STATUSES).optional(),
  search: z.string().trim().max(200).optional(),
  unread: z.coerce.boolean().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});

export interface ConversationCustomer {
  name: string | null;
  email: string | null;
  /** Short anon token claim — the only stable handle for an anonymous visitor. */
  anonId: string | null;
}

export interface ConversationListItem {
  id: string;
  status: string;
  channel: string;
  createdAt: string;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastMessageRole: string | null;
  messageCount: number;
  /** Stateless "needs attention" heuristic — see the route header. */
  unread: boolean;
  hasHandoff: boolean;
  customer: ConversationCustomer;
}

export interface ConversationListResponse {
  items: ConversationListItem[];
  total: number;
  page: number;
  pageSize: number;
}

interface ListRow {
  id: string;
  status: string;
  channel: string;
  created_at: string | Date;
  last_content: string | null;
  last_role: string | null;
  last_at: string | Date | null;
  message_count: number | string;
  has_handoff: boolean;
  customer_name: string | null;
  customer_email: string | null;
  customer_anon: string | null;
}

/** First ~120 chars of the last message, single-lined, for the list row. */
function preview(content: string | null): string | null {
  if (content == null) return null;
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat === "") return null;
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const params = querySchema.parse({
      status: request.nextUrl.searchParams.get("status") ?? undefined,
      search: request.nextUrl.searchParams.get("search") ?? undefined,
      unread: request.nextUrl.searchParams.get("unread") ?? undefined,
      page: request.nextUrl.searchParams.get("page") ?? undefined,
      pageSize: request.nextUrl.searchParams.get("pageSize") ?? undefined,
    });

    const { sql } = drizzleOperators();
    const tid = tenant.id;
    const offset = (params.page - 1) * params.pageSize;

    // Optional filters as composable SQL fragments (empty when absent).
    const statusCond = params.status
      ? sql`and c.status = ${params.status}`
      : sql``;

    const searchCond =
      params.search && params.search !== ""
        ? (() => {
            const like = `%${params.search}%`;
            return sql`and (
              e.name ilike ${like}
              or e.email ilike ${like}
              or exists (
                select 1 from messages ms
                where ms.conversation_id = c.id
                  and ms.tenant_id = ${tid}
                  and ms.content ilike ${like}
              )
            )`;
          })()
        : sql``;

    // "unread" = not closed AND (handoff OR the customer spoke last).
    const unreadCond = params.unread
      ? sql`and c.status <> 'closed' and (
          c.status = 'handoff'
          or exists (
            select 1 from messages lastm
            where lastm.conversation_id = c.id
              and lastm.tenant_id = ${tid}
              and lastm.role = 'user'
              and lastm.seq = (
                select max(m2.seq) from messages m2
                where m2.conversation_id = c.id and m2.tenant_id = ${tid}
              )
          )
        )`
      : sql``;

    // FROM and WHERE are kept as separate fragments so the row query can slot
    // its lateral joins BETWEEN them (joins must precede WHERE) while the count
    // query — which needs no laterals — reuses the same pair.
    const fromClause = sql`
      from conversations c
      left join end_users e
        on e.id = c.end_user_id and e.tenant_id = ${tid}`;
    const whereClause = sql`
      where c.tenant_id = ${tid}
        and c.channel <> 'playground'
        ${statusCond}
        ${searchCond}
        ${unreadCond}`;

    const { rows, total } = await withTenant(tid, async (tx) => {
      const countRes = await tx.execute(
        sql`select count(*)::int as total ${fromClause} ${whereClause}`,
      );
      const total = Number(
        (countRes.rows[0] as { total: number | string } | undefined)?.total ??
          0,
      );

      // ORDER BY the denormalized c.last_message_at (conversations_tenant_last_msg_idx
      // = (tenant_id, last_message_at DESC NULLS LAST)) — NOT the lateral last-message
      // timestamp. The base-table index gives the planner the page order up front, so
      // the three per-row laterals (last message, message count, handoff count) are
      // evaluated only for the LIMIT window instead of for every tenant conversation
      // (the O(all conversations) sort-over-laterals the audit flagged). The displayed
      // last_at reads the same cursor so ordering and shown timestamp never disagree;
      // message-less conversations sink to the bottom (NULLS LAST).
      const rowsRes = await tx.execute(sql`
        select
          c.id, c.status, c.channel, c.created_at,
          e.name as customer_name, e.email as customer_email, e.anon_id as customer_anon,
          lm.content as last_content, lm.role as last_role, c.last_message_at as last_at,
          mc.cnt as message_count,
          (hc.cnt > 0) as has_handoff
        ${fromClause}
        left join lateral (
          select m.content, m.role
          from messages m
          where m.conversation_id = c.id and m.tenant_id = ${tid}
          order by m.seq desc
          limit 1
        ) lm on true
        left join lateral (
          select count(*)::int as cnt from messages m
          where m.conversation_id = c.id and m.tenant_id = ${tid}
        ) mc on true
        left join lateral (
          select count(*)::int as cnt from handoffs h
          where h.conversation_id = c.id and h.tenant_id = ${tid}
        ) hc on true
        ${whereClause}
        order by c.last_message_at desc nulls last
        limit ${params.pageSize} offset ${offset}`);

      return { rows: rowsRes.rows as unknown as ListRow[], total };
    });

    const items: ConversationListItem[] = rows.map((r) => {
      const lastRole = r.last_role ?? null;
      const isClosed = r.status === "closed";
      const unread =
        !isClosed && (r.status === "handoff" || lastRole === "user");
      return {
        id: r.id,
        status: r.status,
        channel: r.channel,
        createdAt: toIso(r.created_at)!,
        lastMessageAt: toIso(r.last_at),
        lastMessagePreview: preview(r.last_content),
        lastMessageRole: lastRole,
        messageCount: Number(r.message_count ?? 0),
        unread,
        hasHandoff: Boolean(r.has_handoff),
        customer: {
          name: r.customer_name,
          email: r.customer_email,
          anonId: r.customer_anon,
        },
      };
    });

    const body: ConversationListResponse = {
      items,
      total,
      page: params.page,
      pageSize: params.pageSize,
    };
    return NextResponse.json(body);
  });
}
