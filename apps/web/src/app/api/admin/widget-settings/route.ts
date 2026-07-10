/**
 * GET/PUT /api/admin/widget-settings — the widget appearance/behavior surface
 * (SPEC §15.2 "widget appearance", §14.1 allowed-domains, §14.3 disclosure).
 *
 * Session-authed (requireTenant); every DB write goes through withTenant. This is
 * a dedicated route, NOT the general /api/admin/tenant PATCH nor the playground's
 * agent-settings route: it owns only the widget-presentation keys and carries its
 * OWN strict field whitelist (@/lib/widget widgetSettingsSchema — the §5.4
 * mass-assignment guard: credit_balance / litellm_key / public_key / model are
 * unreachable). It writes into tenants.settings via a merge that preserves every
 * unrelated key (tone, about, business facts, currency …).
 *
 * GET returns the current effective config (defaults applied), the admin-only
 * allowed-domains list, and the embed install block (snippet + the two
 * same-origin URLs) so the settings UI can render "copy embed code" without a
 * second call.
 */
import { NextResponse } from "next/server";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";
import {
  buildEmbedInfo,
  buildSettingsPatch,
  readStoredDomains,
  resolveWidgetConfig,
  widgetSettingsSchema,
  writeWidgetSettings,
} from "@/lib/widget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function widgetSettingsResponse(tenant: {
  name: string;
  publicKey: string;
  settings: unknown;
}): {
  widget: ReturnType<typeof resolveWidgetConfig>;
  allowedDomains: string[];
  embed: ReturnType<typeof buildEmbedInfo>;
} {
  const settings = (tenant.settings ?? {}) as Record<string, unknown>;
  return {
    widget: resolveWidgetConfig(tenant.name, settings),
    allowedDomains: readStoredDomains(settings),
    embed: buildEmbedInfo(tenant.publicKey),
  };
}

export async function GET(): Promise<Response> {
  try {
    const { tenant } = await requireTenant();
    return NextResponse.json(widgetSettingsResponse(tenant));
  } catch (error) {
    return guardResponse(error);
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can change widget settings.",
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

    const parsed = widgetSettingsSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_body",
          message: "Validation failed.",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    const patch = buildSettingsPatch(parsed.data);
    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: "empty_patch", message: "Provide at least one field to update." },
        { status: 400 },
      );
    }

    const updated = await writeWidgetSettings(tenant.id, patch);
    return NextResponse.json(widgetSettingsResponse(updated));
  } catch (error) {
    return guardResponse(error);
  }
}
