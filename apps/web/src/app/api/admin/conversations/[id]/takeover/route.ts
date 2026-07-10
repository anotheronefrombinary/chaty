/**
 * POST /api/admin/conversations/:id/takeover — pause the agent and assign this
 * conversation to the acting user (SPEC §11.4). Pausing IS the status write:
 * the §4 chat handler already refuses to invoke the model when status != 'ai'.
 *
 * Admin session-authed (requireTenant → RLS-scoped write). On success we NOTIFY
 * the conversation channel so the customer's open widget stream flips to the
 * "a human has joined" state without a poll.
 */
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { notifyConversation, takeoverConversation } from "@/lib/inbox";
import { conversationNotFound, withRouteErrors } from "../../_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidSchema = z.uuid();

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(_req: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant, user } = await requireTenant();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) return conversationNotFound();

    const result = await takeoverConversation(tenant.id, id, user.id);
    if (!result.ok) {
      if (result.reason === "closed") {
        return NextResponse.json(
          { error: "conversation_closed", message: "A closed conversation cannot be taken over." },
          { status: 409 },
        );
      }
      return conversationNotFound();
    }

    await notifyConversation(id, { type: "status", status: "human" });
    return NextResponse.json({ ok: true, status: result.status });
  });
}
