/**
 * GET  /api/admin/catalog — list this tenant's catalog connections with sync
 *      status (SPEC §11.2 / §15.2). Credentials are NEVER returned — only a
 *      masked, secret-free hint plus status / last_sync_at / currency.
 * POST /api/admin/catalog — connect a store (discriminated by `platform`:
 *      woocommerce | shopify | cscart). Credentials stored ENCRYPTED. ONE store
 *      per platform (a reconnect updates the single row in place).
 *
 * Thin per CLAUDE.md: requireTenant() → withTenant service → JSON.
 */
import {
  countCatalogConnections,
  integrationFeature,
  type IntegrationPlatform,
} from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { requireTenant } from "@/lib/guard";
import { requirePlan, requireWithinLimit } from "@/lib/entitlements";
import { connectCatalog, listCatalogConnections } from "./_lib";
import { withRouteErrors } from "./http";

/** The three catalog integration platforms. */
const CATALOG_PLATFORMS = ["woocommerce", "shopify", "cscart"] as const;

/** The request's catalog platform if it is one we gate on, else null (let zod reject). */
function catalogPlatformOf(raw: unknown): IntegrationPlatform | null {
  const p = (raw as { platform?: unknown } | null)?.platform;
  return typeof p === "string" && (CATALOG_PLATFORMS as readonly string[]).includes(p)
    ? (p as IntegrationPlatform)
    : null;
}

export async function GET(): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const items = await listCatalogConnections(tenant.id);
    return NextResponse.json({ items });
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const raw: unknown = await request.json().catch(() => ({}));
    // §11.5 entitlement gate (server-side, unbypassable): does the plan include
    // this integration, and is there room under maxCatalogConnections? (Trial
    // has 0, so its feature gate already denies all catalog platforms.)
    const platform = catalogPlatformOf(raw);
    if (platform) {
      await requirePlan(tenant.id, integrationFeature(platform));
      await requireWithinLimit(tenant.id, "maxCatalogConnections", countCatalogConnections);
    }
    const result = await connectCatalog(tenant.id, raw);
    return NextResponse.json(result, { status: 201 });
  });
}
