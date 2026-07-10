/**
 * GET /api/admin/analytics — the SPEC §11.4 conversation-analysis rollup that
 * powers the Overview "leads captured / unhappy conversations / intents" card.
 *
 * Built from the summary/intent/sentiment/products the idle-analysis worker job
 * wrote onto `conversations` (platform-side inference, 0 credits). Session +
 * tenant scoped; RLS makes every read the caller's own tenant by construction.
 * Thin: requireTenant → getAnalysisAnalytics → respond.
 *
 *   ?days=<1..365>  optional lookback window (default 30, clamped in core).
 */
import { getAnalysisAnalytics } from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardResponse, requireTenant } from "@/lib/guard";

const querySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
});

export async function GET(request: NextRequest): Promise<Response> {
  try {
    const { tenant } = await requireTenant();
    const { days } = querySchema.parse({
      days: request.nextUrl.searchParams.get("days") ?? undefined,
    });
    return NextResponse.json(
      await getAnalysisAnalytics(tenant.id, days !== undefined ? { days } : {}),
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        {
          error: "invalid_input",
          message: "Validation failed.",
          issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        { status: 400 },
      );
    }
    return guardResponse(error);
  }
}
