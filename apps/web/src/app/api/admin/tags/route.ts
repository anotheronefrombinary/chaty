/**
 * GET  /api/admin/tags — the tenant tag palette (quick tags seeded on first read)
 * POST /api/admin/tags — create a custom tag (body: { name, color?, kind? })
 *
 * Thin per CLAUDE.md: requireTenant() → core fn (which opens withTenant itself)
 * → NextResponse.json. SPEC §11.4 "Marking customers".
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { createTag, createTagSchema, listTags, withRouteErrors } from "./_lib";

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const items = await listTags(tenant.id);
    return NextResponse.json({ items });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      raw = {};
    }
    const input = createTagSchema.parse(raw);
    const tag = await createTag(tenant.id, input);
    return NextResponse.json(tag, { status: 201 });
  });
}
