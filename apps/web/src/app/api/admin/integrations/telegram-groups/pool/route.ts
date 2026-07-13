/**
 * POST /api/admin/integrations/telegram-groups/pool — set the conversation-topic
 * capacity pool to exactly the given group ids, in order (SPEC §11.1 group-inbox
 * extension). Body: { groupIds: string[] (uuid) }. Every id must belong to the
 * tenant — a foreign id is rejected (uniform 400, isolation convention).
 *
 * Thin per CLAUDE.md: requireTenant() → zod → tenant-scoped core service → JSON.
 */
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { poolBodySchema, setTelegramGroupPool } from "../_lib";
import { readJsonBody, withRouteErrors } from "../http";

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { groupIds } = poolBodySchema.parse(await readJsonBody(request));
    await setTelegramGroupPool(tenant.id, groupIds);
    return NextResponse.json({ ok: true });
  });
}
