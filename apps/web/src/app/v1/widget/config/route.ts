/**
 * GET /v1/widget/config?key=pk_... — the widget's PUBLIC config endpoint
 * (SPEC §6, §8, §15.3). Thin transport wrapper: all logic (resolve tenant by
 * public_key → 401 on unknown key → non-secret appearance config, with permissive
 * READ CORS + short cache) lives in @/lib/widget.handleWidgetConfig.
 */
import { handleWidgetConfig, widgetConfigCorsPreflight } from "@/lib/widget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function OPTIONS(): Response {
  return widgetConfigCorsPreflight();
}

export function GET(request: Request): Promise<Response> {
  return handleWidgetConfig(request);
}
