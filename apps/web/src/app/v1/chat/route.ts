/**
 * POST /v1/chat — the public widget chat endpoint (SPEC §4, §5, §14.1, §16).
 *
 * Thin transport wrapper: all logic (abuse gate → atomic credit reservation →
 * runAgent → refund-on-error) lives in @/lib/chat.handleChat, which returns the
 * runAgent UI-message stream on success and JSON fallbacks otherwise.
 */
import { handleChat } from "@/lib/chat";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handleChat(req);
}
