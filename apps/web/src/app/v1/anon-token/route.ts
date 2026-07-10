/**
 * POST /v1/anon-token — mint (or renew) the widget's signed anon token
 * (SPEC §6, §14.1 step 0, §17.2). Turnstile-gated server-side when
 * TURNSTILE_SECRET_KEY is set; rate-limited per IP. The widget consumes this in
 * week 4; it is curl-able now.
 */
import { handleAnonToken } from "@/lib/chat";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handleAnonToken(req);
}
