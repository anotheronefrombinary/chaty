/**
 * The conversation "marking" surface (SPEC §11.4 / §15.2 customer sidebar).
 *
 *   GET    /api/admin/conversations/:id/tags — sidebar bundle: conversation tags,
 *          customer tags, notes, recent orders
 *   POST   /api/admin/conversations/:id/tags — assign a tag
 *          body { target: "conversation"|"customer", tagId }
 *   DELETE /api/admin/conversations/:id/tags?target=&tagId= — unassign a tag
 *   PUT    /api/admin/conversations/:id/tags — save customer notes { notes }
 *
 * Thin per CLAUDE.md: requireTenant() → marking core (opens withTenant) →
 * NextResponse.json. Cross-tenant / unknown conversation or tag ids answer 404
 * uniformly (§3 item 4).
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { conversationNotFound, withRouteErrors } from "../../_lib";
import {
  assignSchema,
  assignTag,
  getMarking,
  notesSchema,
  setNotes,
  unassignSchema,
  unassignTag,
} from "./_lib";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(
  _request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const marking = await getMarking(tenant.id, id);
    if (!marking) return conversationNotFound();
    return NextResponse.json(marking);
  });
}

export async function POST(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      raw = {};
    }
    const input = assignSchema.parse(raw);
    const result = await assignTag(tenant.id, id, input);
    switch (result) {
      case "ok":
        return NextResponse.json({ ok: true }, { status: 201 });
      case "conv_not_found":
        return conversationNotFound();
      case "tag_not_found":
        return NextResponse.json({ error: "not_found", message: "Tag not found." }, { status: 404 });
      case "no_customer":
        return NextResponse.json(
          { error: "no_customer", message: "This conversation has no customer to tag." },
          { status: 409 },
        );
    }
  });
}

export async function DELETE(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    const { target, tagId } = unassignSchema.parse({
      target: request.nextUrl.searchParams.get("target") ?? undefined,
      tagId: request.nextUrl.searchParams.get("tagId") ?? undefined,
    });
    const result = await unassignTag(tenant.id, id, target, tagId);
    switch (result) {
      case "ok":
        return NextResponse.json({ ok: true });
      case "conv_not_found":
        return conversationNotFound();
      case "no_customer":
        return NextResponse.json(
          { error: "no_customer", message: "This conversation has no customer." },
          { status: 409 },
        );
    }
  });
}

export async function PUT(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      raw = {};
    }
    const { notes } = notesSchema.parse(raw);
    const result = await setNotes(tenant.id, id, notes);
    if (!result) return conversationNotFound();
    return NextResponse.json({
      notesAvailable: result.available,
      hasCustomer: result.hasCustomer,
      notes: result.notes,
    });
  });
}
