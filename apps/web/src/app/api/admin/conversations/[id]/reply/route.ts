/**
 * POST /api/admin/conversations/:id/reply — a human agent's reply during
 * takeover (SPEC §11.4). Inserts an assistant-role message and costs 0 credits
 * (never touches the ledger). Requires the conversation to be in 'human' mode —
 * take over first. NOTIFY pushes the reply onto the customer's open widget stream.
 *
 * Body: { message: string }
 */
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/guard";
import { notifyConversation, replyToConversation } from "@/lib/inbox";
import { conversationNotFound, withRouteErrors } from "../../_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidSchema = z.uuid();
const bodySchema = z.object({
  message: z.string().trim().min(1).max(4000),
});

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(req: NextRequest, context: RouteContext): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const { id } = await context.params;
    if (!uuidSchema.safeParse(id).success) return conversationNotFound();

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return NextResponse.json({ error: "bad_request", message: "Invalid JSON body." }, { status: 400 });
    }
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "invalid_input", message: "A non-empty message is required." }, { status: 400 });
    }

    const result = await replyToConversation(tenant.id, id, parsed.data.message);
    if (!result.ok) {
      if (result.reason === "not_human") {
        return NextResponse.json(
          { error: "not_in_takeover", message: "Take over the conversation before replying." },
          { status: 409 },
        );
      }
      return conversationNotFound();
    }

    await notifyConversation(id, { type: "message", seq: result.seq });
    return NextResponse.json({ ok: true, messageId: result.messageId, seq: result.seq });
  });
}
