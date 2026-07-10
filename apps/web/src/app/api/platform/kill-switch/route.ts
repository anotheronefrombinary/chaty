/**
 * POST /api/platform/kill-switch — flip the §17.3 platform-wide kill switch
 * (SPEC §15.4 global config). Distinct from per-tenant agent_paused: this halts
 * every tenant's agent at once. Body: { paused: boolean }.
 *
 * The chat handler reads platform_flags.platform_paused on getAppDb() (no GUC);
 * this is the only write path, gated by requirePlatformAdmin.
 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { setPlatformPaused } from "@chaty/db";
import { requirePlatformAdmin } from "@/lib/platform/guard";
import { withPlatformRoute } from "../_lib";

const bodySchema = z.object({ paused: z.boolean() });

export async function POST(request: Request): Promise<Response> {
  return withPlatformRoute(async () => {
    await requirePlatformAdmin();
    const raw = await request.json().catch(() => ({}));
    const { paused } = bodySchema.parse(raw);
    await setPlatformPaused(paused);
    return NextResponse.json({ ok: true, paused });
  });
}
