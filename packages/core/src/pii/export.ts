/**
 * SPEC §14.6 — per-end-user data export (a data-subject ACCESS request). Backs
 * GET /api/admin/end-users/:id/export, the "self-service export" tooling the
 * LIVE privacy policy (§8) and DPA (§3(e)) promise so a Client can hand a data
 * subject a complete copy of their personal data.
 *
 * Assembles, inside ONE withTenant transaction (RLS-bound app role), everything
 * chaty holds about the person: their profile, tags, every conversation with its
 * messages / handoffs / conversation-tags, and every order (linked directly or
 * through one of their conversations). A foreign/unknown id reads as absent under
 * the caller's tenant GUC, so the service returns null and the route answers the
 * uniform 404 (SPEC §3 item 4).
 */
import {
  conversationTags,
  endUserTags,
  tags,
  withTenant,
} from "@chaty/db";
import { drizzleOperators } from "../products/operators";

/** Normalize a driver Date / ISO string to an ISO string. Null-safe. */
function toIso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export interface ExportTag {
  id: string;
  name: string;
  kind: string;
  color: string | null;
}

export interface ExportMessage {
  id: string;
  role: string;
  content: string | null;
  toolCalls: unknown;
  attachments: unknown;
  isPlayground: boolean;
  createdAt: string | null;
}

export interface ExportHandoff {
  id: string;
  reason: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  createdAt: string | null;
}

export interface ExportConversation {
  id: string;
  channel: string;
  status: string;
  summary: string | null;
  intent: string | null;
  sentiment: string | null;
  createdAt: string | null;
  tags: ExportTag[];
  messages: ExportMessage[];
  handoffs: ExportHandoff[];
}

export interface ExportOrder {
  id: string;
  status: string;
  total: string;
  currency: string;
  items: unknown;
  customer: {
    name: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    comment: string | null;
  };
  source: string;
  externalId: string | null;
  conversationId: string | null;
  createdAt: string | null;
}

export interface EndUserExport {
  /** When the export was generated (ISO). */
  exportedAt: string;
  tenantId: string;
  endUser: {
    id: string;
    anonId: string;
    email: string | null;
    name: string | null;
    notes: string | null;
    memorySummary: string | null;
    createdAt: string | null;
  };
  tags: ExportTag[];
  conversations: ExportConversation[];
  orders: ExportOrder[];
}

/**
 * Build the complete data-subject export for one end_user, or null when the id
 * is missing or belongs to another tenant (→ uniform 404).
 */
export async function exportEndUser(
  tenantId: string,
  endUserId: string,
): Promise<EndUserExport | null> {
  const { and, eq, inArray } = drizzleOperators();

  return withTenant(tenantId, async (tx) => {
    const endUser = await tx.query.endUsers.findFirst({
      where: (u, ops) => ops.and(ops.eq(u.id, endUserId), ops.eq(u.tenantId, tenantId)),
    });
    if (!endUser) return null; // missing OR foreign (RLS-invisible) → uniform 404

    const conversationRows = await tx.query.conversations.findMany({
      where: (c, ops) =>
        ops.and(ops.eq(c.endUserId, endUserId), ops.eq(c.tenantId, tenantId)),
      orderBy: (c, ops) => [ops.asc(c.createdAt)],
    });
    const conversationIds = conversationRows.map((c) => c.id);

    // Messages, handoffs and per-conversation tags for the whole set, grouped in
    // JS. Guard the inArray on an empty set (an inArray([]) is a valid but always
    // -false predicate; skipping the query is cheaper and clearer).
    const messageRows = conversationIds.length
      ? await tx.query.messages.findMany({
          where: (m, ops) =>
            ops.and(
              ops.eq(m.tenantId, tenantId),
              ops.inArray(m.conversationId, conversationIds),
            ),
          orderBy: (m, ops) => [ops.asc(m.createdAt), ops.asc(m.seq)],
        })
      : [];

    const handoffRows = conversationIds.length
      ? await tx.query.handoffs.findMany({
          where: (h, ops) =>
            ops.and(
              ops.eq(h.tenantId, tenantId),
              ops.inArray(h.conversationId, conversationIds),
            ),
          orderBy: (h, ops) => [ops.asc(h.createdAt)],
        })
      : [];

    // Orders linked to the person directly OR through one of their conversations.
    const orderRows = await tx.query.orders.findMany({
      where: (o, ops) =>
        ops.and(
          ops.eq(o.tenantId, tenantId),
          conversationIds.length
            ? ops.or(
                ops.eq(o.endUserId, endUserId),
                ops.inArray(o.conversationId, conversationIds),
              )
            : ops.eq(o.endUserId, endUserId),
        ),
      orderBy: (o, ops) => [ops.asc(o.createdAt)],
    });

    // Tags on the end_user profile.
    const euTagRows = await tx
      .select({
        id: tags.id,
        name: tags.name,
        kind: tags.kind,
        color: tags.color,
      })
      .from(endUserTags)
      .innerJoin(tags, eq(tags.id, endUserTags.tagId))
      .where(
        and(eq(endUserTags.tenantId, tenantId), eq(endUserTags.endUserId, endUserId)),
      );

    // Tags on each conversation (grouped by conversation).
    const convTagRows = conversationIds.length
      ? await tx
          .select({
            conversationId: conversationTags.conversationId,
            id: tags.id,
            name: tags.name,
            kind: tags.kind,
            color: tags.color,
          })
          .from(conversationTags)
          .innerJoin(tags, eq(tags.id, conversationTags.tagId))
          .where(
            and(
              eq(conversationTags.tenantId, tenantId),
              inArray(conversationTags.conversationId, conversationIds),
            ),
          )
      : [];

    // --- group children by conversation id ---
    function groupBy<Row, Out>(
      rows: Row[],
      key: (row: Row) => string,
      map: (row: Row) => Out,
    ): Map<string, Out[]> {
      const out = new Map<string, Out[]>();
      for (const row of rows) {
        const k = key(row);
        let bucket = out.get(k);
        if (!bucket) {
          bucket = [];
          out.set(k, bucket);
        }
        bucket.push(map(row));
      }
      return out;
    }

    const messagesByConv = groupBy(
      messageRows,
      (m) => m.conversationId,
      (m): ExportMessage => ({
        id: m.id,
        role: m.role,
        content: m.content,
        toolCalls: m.toolCalls,
        attachments: m.attachments,
        isPlayground: m.isPlayground,
        createdAt: toIso(m.createdAt),
      }),
    );
    const handoffsByConv = groupBy(
      handoffRows,
      (h) => h.conversationId,
      (h): ExportHandoff => ({
        id: h.id,
        reason: h.reason,
        contactEmail: h.contactEmail,
        contactPhone: h.contactPhone,
        createdAt: toIso(h.createdAt),
      }),
    );
    const tagsByConv = groupBy(
      convTagRows,
      (t) => t.conversationId,
      (t): ExportTag => ({ id: t.id, name: t.name, kind: t.kind, color: t.color }),
    );

    const conversations: ExportConversation[] = conversationRows.map((c) => ({
      id: c.id,
      channel: c.channel,
      status: c.status,
      summary: c.summary,
      intent: c.intent,
      sentiment: c.sentiment,
      createdAt: toIso(c.createdAt),
      tags: tagsByConv.get(c.id) ?? [],
      messages: messagesByConv.get(c.id) ?? [],
      handoffs: handoffsByConv.get(c.id) ?? [],
    }));

    const orders: ExportOrder[] = orderRows.map((o) => ({
      id: o.id,
      status: o.status,
      total: String(o.total),
      currency: o.currency,
      items: o.items,
      customer: {
        name: o.customerName,
        phone: o.phone,
        email: o.email,
        address: o.address,
        comment: o.comment,
      },
      source: o.source,
      externalId: o.externalId,
      conversationId: o.conversationId,
      createdAt: toIso(o.createdAt),
    }));

    return {
      exportedAt: new Date().toISOString(),
      tenantId,
      endUser: {
        id: endUser.id,
        anonId: endUser.anonId,
        email: endUser.email,
        name: endUser.name,
        notes: endUser.notes,
        memorySummary: endUser.memorySummary,
        createdAt: toIso(endUser.createdAt),
      },
      tags: euTagRows.map((t) => ({
        id: t.id,
        name: t.name,
        kind: t.kind,
        color: t.color,
      })),
      conversations,
      orders,
    } satisfies EndUserExport;
  });
}
