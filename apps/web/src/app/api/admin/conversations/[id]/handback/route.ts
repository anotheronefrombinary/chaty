/**
 * POST /api/admin/conversations/:id/handback — resume the AI agent (SPEC §11.4).
 * Clears status back to 'ai' and drops the assignment; the §4 chat handler will
 * invoke the model again on the customer's next turn. NOTIFY so the widget drops
 * the "a human has joined" banner.
 */
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { handbackConversation, notifyConversation } from "@/lib/inbox";
import { conversationNotFound, withRouteErrors } from "../../_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidSchema = z.uuid();

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(_req: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) return conversationNotFound();

    const result = await handbackConversation(tenant.id, id);
    if (!result.ok) {
      if (result.reason === "closed") {
        return NextResponse.json(
          { error: "conversation_closed", message: "A closed conversation cannot be handed back." },
          { status: 409 },
        );
      }
      return conversationNotFound();
    }

    await notifyConversation(id, { type: "status", status: "ai" });
    return NextResponse.json({ ok: true, status: result.status });
  });
}
