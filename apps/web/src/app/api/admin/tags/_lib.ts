/**
 * Tag palette — the tenant-scoped CRM-lite tag set (SPEC §11.4 "Marking
 * customers"). These functions are the security-relevant core: every read and
 * write opens its own withTenant transaction (iron rule 2), so RLS scopes each
 * row to the caller's tenant and a foreign id is indistinguishable from a
 * missing one (§3 item 4). The route handlers on top are thin (requireTenant →
 * these → NextResponse.json).
 *
 * Not a route file — Next only routes the route.ts specials; this is imported by
 * ./route.ts, ./[tagId]/route.ts, and the DB-backed tests.
 */
import { drizzleOperators } from "@chaty/core";
import { tags, withTenant, type TenantTx } from "@chaty/db";
import { NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, guardResponse } from "../../../../lib/guard";

const { and, eq } = drizzleOperators();

// ---------------------------------------------------------------------------
// Error mapping (same posture as the conversations / orders route helpers —
// each API area owns its uniform failure shape).
// ---------------------------------------------------------------------------

export async function withRouteErrors(
  fn: () => Promise<Response>,
): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          error: "invalid_input",
          message: "Validation failed.",
          issues: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }
    return guardResponse(error);
  }
}

/** Uniform 404 — missing AND foreign tag ids alike (RLS makes them identical). */
export function tagNotFound(): NextResponse {
  return NextResponse.json(
    { error: "not_found", message: "Tag not found." },
    { status: 404 },
  );
}

// ---------------------------------------------------------------------------
// Quick tags (§11.4) — the four built-ins the picker always offers. Seeded once
// per tenant, on first palette read, when the tenant has no tags at all; a
// deleted quick tag is NOT resurrected (we only seed into an empty palette).
// ---------------------------------------------------------------------------

export const TAG_KINDS = ["lead", "vip", "complaint", "spam", "custom"] as const;
export type TagKind = (typeof TAG_KINDS)[number];

export const QUICK_TAGS: ReadonlyArray<{ kind: TagKind; name: string; color: string }> = [
  { kind: "lead", name: "Lead", color: "#16a34a" },
  { kind: "vip", name: "VIP", color: "#7c3aed" },
  { kind: "complaint", name: "Complaint", color: "#dc2626" },
  { kind: "spam", name: "Spam", color: "#64748b" },
];

const QUICK_ORDER: Record<string, number> = {
  lead: 0,
  vip: 1,
  complaint: 2,
  spam: 3,
  custom: 9,
};

export interface TagDTO {
  id: string;
  name: string;
  color: string | null;
  kind: string;
  createdAt: string | null;
}

/** #rgb or #rrggbb, case-insensitive. */
const colorSchema = z
  .string()
  .trim()
  .regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "Color must be a hex value like #22c55e");

export const createTagSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(40),
  color: colorSchema.optional(),
  /** Callers create custom tags; quick kinds are seeded server-side. */
  kind: z.enum(["custom", "lead", "vip", "complaint", "spam"]).optional(),
});
export type CreateTagInput = z.infer<typeof createTagSchema>;

const uuidSchema = z.uuid();

function toDto(row: {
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

/** Quick-tags-first, then custom alphabetically — a stable palette order. */
function sortTags(rows: TagDTO[]): TagDTO[] {
  return [...rows].sort((a, b) => {
    const ka = QUICK_ORDER[a.kind] ?? 5;
    const kb = QUICK_ORDER[b.kind] ?? 5;
    if (ka !== kb) return ka - kb;
    return a.name.localeCompare(b.name);
  });
}

async function seedQuickTagsTx(tx: TenantTx, tenantId: string): Promise<void> {
  const existing = await tx.query.tags.findFirst({ columns: { id: true } });
  if (existing) return; // never resurrect a deleted quick tag
  await tx
    .insert(tags)
    .values(
      QUICK_TAGS.map((q) => ({
        tenantId,
        name: q.name,
        color: q.color,
        kind: q.kind,
      })),
    )
    .onConflictDoNothing({ target: [tags.tenantId, tags.name] });
}

/** The full tenant palette, quick tags seeded on first read. */
export async function listTags(tenantId: string): Promise<TagDTO[]> {
  const rows = await withTenant(tenantId, async (tx) => {
    await seedQuickTagsTx(tx, tenantId);
    return tx.query.tags.findMany({
      columns: { id: true, name: true, color: true, kind: true, createdAt: true },
      where: (t, { eq: e }) => e(t.tenantId, tenantId),
    });
  });
  return sortTags(rows.map(toDto));
}

/**
 * Create a custom tag. Idempotent by (tenant, name): re-creating an existing
 * name returns the existing row rather than erroring, so the picker's
 * create-then-assign flow is safe to retry.
 */
export async function createTag(
  tenantId: string,
  input: CreateTagInput,
): Promise<TagDTO> {
  const name = input.name.trim();
  const row = await withTenant(tenantId, async (tx) => {
    const [inserted] = await tx
      .insert(tags)
      .values({
        tenantId,
        name,
        color: input.color ?? null,
        kind: input.kind ?? "custom",
      })
      .onConflictDoNothing({ target: [tags.tenantId, tags.name] })
      .returning({
        id: tags.id,
        name: tags.name,
        color: tags.color,
        kind: tags.kind,
        createdAt: tags.createdAt,
      });
    if (inserted) return inserted;
    const found = await tx.query.tags.findFirst({
      columns: { id: true, name: true, color: true, kind: true, createdAt: true },
      where: (t, { and: a, eq: e }) => a(e(t.tenantId, tenantId), e(t.name, name)),
    });
    if (!found) throw new Error("createTag: tag vanished between insert and select");
    return found;
  });
  return toDto(row);
}

/** Delete a tag (cascades to its conversation/end-user joins). 404 if foreign/missing. */
export async function deleteTag(tenantId: string, tagId: string): Promise<void> {
  if (!uuidSchema.safeParse(tagId).success) throw new GuardError(404, "not_found", "Tag not found.");
  const deleted = await withTenant(tenantId, async (tx) => {
    const rows = await tx
      .delete(tags)
      .where(and(eq(tags.id, tagId), eq(tags.tenantId, tenantId)))
      .returning({ id: tags.id });
    return rows.length > 0;
  });
  if (!deleted) throw new GuardError(404, "not_found", "Tag not found.");
}
