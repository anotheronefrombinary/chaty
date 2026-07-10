/**
 * POST /api/platform/dead-letters/:id/reenqueue — re-drive an exhausted job back
 * onto its original queue (SPEC §14.5 dead-letter view). Safe to repeat:
 * downstream handlers are idempotent (webhook_events insert-first +
 * ledger_purchase_ref; sync/ingest upserts). Gated by requirePlatformAdmin.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { requirePlatformAdmin } from "@/lib/platform/guard";
import { reenqueueDeadLetter } from "@/lib/platform/dead-letters";
import { withPlatformRoute } from "../../../_lib";

const uuidSchema = z.uuid();

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(
  _request: Request,
  context: RouteContext,
): Promise<Response> {
  return withPlatformRoute(async () => {
    await requirePlatformAdmin();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) {
      return NextResponse.json(
        { error: "not_found", message: "Dead-letter job not found." },
        { status: 404 },
      );
    }

    const result = await reenqueueDeadLetter(id);
    if (!result.ok) {
      const status = result.reason === "not_found" ? 404 : 409;
      return NextResponse.json(
        { error: result.reason, message: `Could not re-enqueue: ${result.reason}.` },
        { status },
      );
    }
    return NextResponse.json({
      ok: true,
      newJobId: result.newJobId,
      queue: result.queue,
    });
  });
}
