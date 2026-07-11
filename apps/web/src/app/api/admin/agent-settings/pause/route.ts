/**
 * POST /api/admin/agent-settings/pause — pause or resume this tenant's agent
 * (SPEC §15.2 Settings danger zone). Owner-only. Body: { paused: boolean }.
 *
 * While paused, lib/chat/handler.ts short-circuits the agent to the offline
 * state (no model call, no credit spend); the contact form still works so
 * customers can leave details. Reversible — resume with { paused: false }.
 */
import { toTenantProfile } from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";
import { setAgentPaused } from "./_lib";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.strictObject({ paused: z.boolean() });

export async function POST(request: Request): Promise<Response> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can pause the agent.",
      );
    }

    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }

    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "invalid_body", message: "Provide { paused: boolean }." },
        { status: 400 },
      );
    }

    const updated = await setAgentPaused(tenant.id, parsed.data.paused);
    return NextResponse.json({ tenant: toTenantProfile(updated), role });
  } catch (error) {
    return guardResponse(error);
  }
}
