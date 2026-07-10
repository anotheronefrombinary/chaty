/**
 * GET    /api/admin/business-facts        — list this tenant's structured facts
 * PUT    /api/admin/business-facts        — upsert ONE fact { key, value }
 * DELETE /api/admin/business-facts?key=…   — remove ONE fact
 *
 * SPEC §16.1 truth boundary: these are the structured facts the agent answers
 * from verbatim (hours, address, phone, payment methods, delivery zones,
 * custom:*). The per-key value shape is validated inside @chaty/core
 * (upsertBusinessFact → parseBusinessFact); a bad shape surfaces as 400.
 *
 * Thin per CLAUDE.md: requireTenant() → core service (which opens withTenant
 * itself) → NextResponse.json. RLS makes another tenant's facts read as
 * nonexistent, so "not yours" is indistinguishable from "does not exist"
 * (uniform 404 posture) — but this surface has no resource id in the URL: every
 * read/write is scoped to the session tenant's id by construction.
 */
import {
  deleteBusinessFact,
  listBusinessFacts,
  upsertBusinessFact,
} from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { GuardError, requireTenant } from "../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "./_lib";
import { z } from "zod";

// strict: a smuggled top-level field (e.g. tenant_id) is rejected loudly, not
// silently stripped. The tenant is ALWAYS the session tenant — never the body.
const putBodySchema = z.strictObject({
  key: z.string().min(1),
  value: z.unknown(),
});

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    return NextResponse.json({ facts: await listBusinessFacts(tenant.id) });
  });
}

export async function PUT(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can edit business facts.",
      );
    }
    const body = putBodySchema.parse(await readJsonBody(request));
    const fact = await upsertBusinessFact(tenant.id, body.key, body.value);
    return NextResponse.json({ fact });
  });
}

export async function DELETE(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can edit business facts.",
      );
    }
    const key = request.nextUrl.searchParams.get("key");
    if (!key) {
      return NextResponse.json(
        { error: "invalid_input", message: "Provide a ?key= to delete." },
        { status: 400 },
      );
    }
    return NextResponse.json(await deleteBusinessFact(tenant.id, key));
  });
}
