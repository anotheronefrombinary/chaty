/**
 * POST /v1/handoff/contact — save a customer's contact when the AI is offline
 * (SPEC §6, §14.4). anonToken-authed + rate-limited; writes to end_users/handoffs
 * and fires the owner handoff alert with the last lines + admin deep link.
 */
import { handleContact } from "@/lib/chat";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handleContact(req);
}
