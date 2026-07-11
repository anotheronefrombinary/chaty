/**
 * The public GET /v1/widget/config logic (SPEC §6, §8, §15.3).
 *
 * This function IS the endpoint — app/v1/widget/config/route.ts is a one-liner
 * that calls it, mirroring lib/chat/handler.ts. Keeping the logic here (with a
 * RELATIVE import of the pre-tenant resolver) makes the 401 / CORS / no-leakage
 * behavior unit-testable without the `@/` path alias the route files use.
 *
 * Contract: resolve the tenant by public_key exactly like /v1/chat; unknown or
 * missing key → 401; the body carries ONLY the non-secret appearance/behavior
 * fields from resolveWidgetConfig — never litellm_key, credit balance, the model
 * override, or the raw settings blob.
 */
import { getTenantByPublicKey } from "../chat";
// Import the dependency-free config gate directly (not the uploads barrel) so the
// widget-config route doesn't pull in sharp / the S3 SDK it never uses.
import { uploadsConfigured } from "../uploads/config";
import { readUploadsToggle, resolveWidgetConfig } from "./config";

/**
 * Permissive READ CORS. The iframe app fetches this; today same-origin
 * (chaty.ge), but the loader may be CDN-hosted later. No credentials are sent,
 * so `*` is safe.
 */
export const WIDGET_CONFIG_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

/** 204 preflight response for OPTIONS /v1/widget/config. */
export function widgetConfigCorsPreflight(): Response {
  return new Response(null, {
    status: 204,
    headers: { ...WIDGET_CONFIG_CORS, "Access-Control-Max-Age": "86400" },
  });
}

export async function handleWidgetConfig(request: Request): Promise<Response> {
  const key = new URL(request.url).searchParams.get("key");
  const tenant = await getTenantByPublicKey(key);

  if (!tenant) {
    return new Response(
      JSON.stringify({ error: "unknown_key", message: "Unknown or missing widget key." }),
      {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...WIDGET_CONFIG_CORS,
        },
      },
    );
  }

  // §14.3 uploads are available only when the platform bucket is configured AND
  // this tenant hasn't turned the feature off.
  const uploadsEnabled = uploadsConfigured() && readUploadsToggle(tenant.settings);
  const config = resolveWidgetConfig(tenant.name, tenant.settings, { uploadsEnabled });
  return new Response(JSON.stringify(config), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=60",
      ...WIDGET_CONFIG_CORS,
    },
  });
}
