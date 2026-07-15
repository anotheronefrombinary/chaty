/**
 * POST /api/admin/translate/preview — §5 ad-hoc translation preview. Body
 * { text, locale }. GATED on GOOGLE_TRANSLATE_API_KEY (503
 * translations_not_configured when absent). The upstream client fails SOFT
 * (null on any HTTP/parse error) → 502. Returns { text }.
 * Thin per CLAUDE.md: requireTenant() → zod → the Google v2 client → JSON.
 */
import { googleTranslateBatch, localeSchema } from "@chaty/core";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "../../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../../products/_lib";

const previewSchema = z.strictObject({
  text: z.string().min(1).max(5000),
  locale: localeSchema,
});

export async function POST(request: Request): Promise<Response> {
  return withRouteErrors(async () => {
    await requireTenant();
    const { text, locale } = previewSchema.parse(await readJsonBody(request));
    const apiKey = process.env["GOOGLE_TRANSLATE_API_KEY"];
    if (!apiKey) {
      return NextResponse.json({ error: "translations_not_configured" }, { status: 503 });
    }
    const out = await googleTranslateBatch([text], locale, apiKey);
    if (out === null) {
      return NextResponse.json({ error: "translate_failed" }, { status: 502 });
    }
    return NextResponse.json({ text: out[0] ?? "" });
  });
}
