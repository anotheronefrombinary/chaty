/**
 * Conversation "marking" — the sidebar bundle for one thread (SPEC §11.4 /
 * §15.2): the tags applied to the conversation, the tags + free-form notes +
 * recent orders for its customer (end_user). Every read/write opens its own
 * withTenant transaction (iron rule 2); a foreign conversation or tag id reads
 * as nonexistent under the caller's RLS context, so "not yours" and "missing"
 * are one uniform 404 (§3 item 4).
 *
 * NOTES STORAGE (flagged): free-form customer notes live on `end_users.notes`,
 * a column NOT present in the shipped phase-2 schema (migration 0006 added no
 * notes column, and only the migrations agent may add one). Reads/writes here
 * use raw SQL and tolerate the column's absence: if Postgres reports
 * undefined_column (42703) the bundle returns notesAvailable=false and the UI
 * degrades to read-only. The instant an `end_users.notes text` column lands the
 * feature activates with no code change. See the final-message flag.
 *
 * Not a route file — imported by ./route.ts and the DB-backed tests.
 */
import { drizzleOperators } from "@chaty/core";
import {
  conversationTags,
  endUserTags,
  orders,
  withTenant,
  type TenantTx,
} from "@chaty/db";
import { z } from "zod";
import type { TagDTO } from "../../../tags/_lib";

const { and, eq, sql } = drizzleOperators();

const uuidSchema = z.uuid();

export const MARKING_TARGETS = ["conversation", "customer"] as const;
export type MarkingTarget = (typeof MARKING_TARGETS)[number];

export const assignSchema = z.object({
  target: z.enum(MARKING_TARGETS),
  tagId: z.uuid(),
});
export type AssignInput = z.infer<typeof assignSchema>;

export const unassignSchema = z.object({
  target: z.enum(MARKING_TARGETS),
  tagId: z.string().min(1).max(64),
});

export const notesSchema = z.object({
  notes: z.string().max(5000),
});

export interface OrderSummary {
  id: string;
  status: string;
  total: string;
  currency: string;
  itemCount: number;
  createdAt: string | null;
}

export interface MarkingResponse {
  /** Tags applied to this conversation. */
  conversation: TagDTO[];
  /** Tags applied to the customer (end_user); null when the thread has none. */
  customer: TagDTO[] | null;
  hasCustomer: boolean;
  /** end_user id — powers the "past orders" deep link. */
  customerId: string | null;
  notes: string | null;
  /** false until an `end_users.notes` column exists (see file header). */
  notesAvailable: boolean;
  /** The customer's most recent orders (empty when none / no customer). */
  orders: OrderSummary[];
}

export type AssignResult = "ok" | "conv_not_found" | "tag_not_found" | "no_customer";
export type UnassignResult = "ok" | "conv_not_found" | "no_customer";
export interface NotesResult {
  available: boolean;
  hasCustomer: boolean;
  notes: string | null;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface ConvRow {
  id: string;
  endUserId: string | null;
}

/** Resolve the (RLS-scoped) conversation; null for missing/foreign/playground. */
async function resolveConv(
  tx: TenantTx,
  tenantId: string,
  conversationId: string,
): Promise<ConvRow | null> {
  const conv = await tx.query.conversations.findFirst({
    columns: { id: true, endUserId: true, channel: true },
    where: (c, { and: a, eq: e }) => a(e(c.id, conversationId), e(c.tenantId, tenantId)),
  });
  if (!conv) return null;
  if (conv.channel === "playground") return null; // never taggable via this surface
  return { id: conv.id, endUserId: conv.endUserId };
}

function tagToDto(row: {
  id: string;
  name: string;
  color: string | null;
  kind: string;
  createdAt: Date | string | null;
}): TagDTO {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    kind: row.kind,
    createdAt:
      row.createdAt == null
        ? null
        : row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : String(row.createdAt),
  };
}

function toIso(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function itemCount(raw: unknown): number {
  return Array.isArray(raw) ? raw.length : 0;
}

/**
 * The pg "undefined_column" (42703) test — used to make notes degrade gracefully
 * while `end_users.notes` does not yet exist. Walks the error cause chain.
 */
function isUndefinedColumn(error: unknown): boolean {
  let cur: unknown = error;
  for (let i = 0; i < 5 && cur; i++) {
    const rec = cur as { code?: unknown; message?: unknown; cause?: unknown };
    if (rec.code === "42703") return true;
    if (typeof rec.message === "string" && /column .*notes.* does not exist/i.test(rec.message)) {
      return true;
    }
    cur = rec.cause;
  }
  return false;
}

async function tagsByIds(
  tx: TenantTx,
  tenantId: string,
  ids: string[],
): Promise<TagDTO[]> {
  if (ids.length === 0) return [];
  const rows = await tx.query.tags.findMany({
    columns: { id: true, name: true, color: true, kind: true, createdAt: true },
    where: (t, { and: a, eq: e, inArray }) => a(e(t.tenantId, tenantId), inArray(t.id, ids)),
  });
  return rows.map(tagToDto).sort((a, b) => a.name.localeCompare(b.name));
}

async function readNotes(tenantId: string, endUserId: string): Promise<{ available: boolean; notes: string | null }> {
  try {
    return await withTenant(tenantId, async (tx) => {
      const res = await tx.execute<{ notes: string | null }>(
        sql`select notes from end_users where id = ${endUserId} and tenant_id = ${tenantId}`,
      );
      const row = res.rows[0];
      return { available: true, notes: (row?.notes ?? null) as string | null };
    });
  } catch (error) {
    if (isUndefinedColumn(error)) return { available: false, notes: null };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/** Full sidebar bundle for one thread, or null (→ 404) for missing/foreign. */
export async function getMarking(
  tenantId: string,
  conversationId: string,
): Promise<MarkingResponse | null> {
  if (!uuidSchema.safeParse(conversationId).success) return null;

  const base = await withTenant(tenantId, async (tx) => {
    const conv = await resolveConv(tx, tenantId, conversationId);
    if (!conv) return null;

    const convTagIds = (
      await tx.query.conversationTags.findMany({
        columns: { tagId: true },
        where: (ct, { and: a, eq: e }) =>
          a(e(ct.tenantId, tenantId), e(ct.conversationId, conversationId)),
      })
    ).map((r) => r.tagId);
    const conversation = await tagsByIds(tx, tenantId, convTagIds);

    let customer: TagDTO[] | null = null;
    let orderRows: OrderSummary[] = [];
    if (conv.endUserId) {
      const euTagIds = (
        await tx.query.endUserTags.findMany({
          columns: { tagId: true },
          where: (et, { and: a, eq: e }) =>
            a(e(et.tenantId, tenantId), e(et.endUserId, conv.endUserId!)),
        })
      ).map((r) => r.tagId);
      customer = await tagsByIds(tx, tenantId, euTagIds);

      const rows = await tx.query.orders.findMany({
        columns: { id: true, status: true, total: true, currency: true, items: true, createdAt: true },
        where: (o, { and: a, eq: e }) =>
          a(e(o.tenantId, tenantId), e(o.endUserId, conv.endUserId!)),
        orderBy: (o, { desc }) => [desc(o.createdAt)],
        limit: 5,
      });
      orderRows = rows.map((o) => ({
        id: o.id,
        status: o.status,
        total: o.total,
        currency: o.currency,
        itemCount: itemCount(o.items),
        createdAt: toIso(o.createdAt),
      }));
    }

    return { endUserId: conv.endUserId, conversation, customer, orders: orderRows };
  });

  if (!base) return null;

  let notes: string | null = null;
  let notesAvailable = true;
  if (base.endUserId) {
    const r = await readNotes(tenantId, base.endUserId);
    notesAvailable = r.available;
    notes = r.notes;
  }

  return {
    conversation: base.conversation,
    customer: base.customer,
    hasCustomer: base.endUserId != null,
    customerId: base.endUserId,
    notes,
    notesAvailable,
    orders: base.orders,
  };
}

/** Apply a tag to the conversation or its customer (idempotent). */
export async function assignTag(
  tenantId: string,
  conversationId: string,
  input: AssignInput,
): Promise<AssignResult> {
  if (!uuidSchema.safeParse(conversationId).success) return "conv_not_found";
  if (!uuidSchema.safeParse(input.tagId).success) return "tag_not_found";

  return withTenant(tenantId, async (tx): Promise<AssignResult> => {
    const conv = await resolveConv(tx, tenantId, conversationId);
    if (!conv) return "conv_not_found";

    const tag = await tx.query.tags.findFirst({
      columns: { id: true },
      where: (t, { and: a, eq: e }) => a(e(t.id, input.tagId), e(t.tenantId, tenantId)),
    });
    if (!tag) return "tag_not_found";

    if (input.target === "conversation") {
      await tx
        .insert(conversationTags)
        .values({ tenantId, conversationId, tagId: input.tagId })
        .onConflictDoNothing();
      return "ok";
    }
    if (!conv.endUserId) return "no_customer";
    await tx
      .insert(endUserTags)
      .values({ tenantId, endUserId: conv.endUserId, tagId: input.tagId })
      .onConflictDoNothing();
    return "ok";
  });
}

/** Remove a tag from the conversation or its customer (idempotent). */
export async function unassignTag(
  tenantId: string,
  conversationId: string,
  target: MarkingTarget,
  tagId: string,
): Promise<UnassignResult> {
  if (!uuidSchema.safeParse(conversationId).success) return "conv_not_found";
  if (!uuidSchema.safeParse(tagId).success) return "ok"; // foreign tag → nothing to remove

  return withTenant(tenantId, async (tx): Promise<UnassignResult> => {
    const conv = await resolveConv(tx, tenantId, conversationId);
    if (!conv) return "conv_not_found";

    if (target === "conversation") {
      await tx
        .delete(conversationTags)
        .where(
          and(
            eq(conversationTags.tenantId, tenantId),
            eq(conversationTags.conversationId, conversationId),
            eq(conversationTags.tagId, tagId),
          ),
        );
      return "ok";
    }
    if (!conv.endUserId) return "no_customer";
    await tx
      .delete(endUserTags)
      .where(
        and(
          eq(endUserTags.tenantId, tenantId),
          eq(endUserTags.endUserId, conv.endUserId),
          eq(endUserTags.tagId, tagId),
        ),
      );
    return "ok";
  });
}

/** Save the customer's free-form notes. null (→ 404) for missing/foreign thread. */
export async function setNotes(
  tenantId: string,
  conversationId: string,
  notes: string | null,
): Promise<NotesResult | null> {
  if (!uuidSchema.safeParse(conversationId).success) return null;

  const conv = await withTenant(tenantId, (tx) => resolveConv(tx, tenantId, conversationId));
  if (!conv) return null;
  if (!conv.endUserId) return { available: true, hasCustomer: false, notes: null };

  const value = notes && notes.trim() !== "" ? notes.trim() : null;
  try {
    await withTenant(tenantId, async (tx) => {
      await tx.execute(
        sql`update end_users set notes = ${value} where id = ${conv.endUserId} and tenant_id = ${tenantId}`,
      );
    });
    return { available: true, hasCustomer: true, notes: value };
  } catch (error) {
    if (isUndefinedColumn(error)) return { available: false, hasCustomer: true, notes: null };
    throw error;
  }
}
