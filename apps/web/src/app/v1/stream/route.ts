/**
 * GET /v1/stream?conversation=… — the §11.4 persistent takeover SSE channel.
 *
 * Thin transport wrapper: all logic (auth like /v1/chat on the widget side or
 * the admin session, per-container cap, LISTEN/NOTIFY wake, seq replay, heartbeat)
 * lives in @/lib/inbox.handleStream.
 */
import { handleStream } from "@/lib/inbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return handleStream(req);
}
