/**
 * GET    /api/admin/translations?entityType=&entityId= — all translation rows
 *        for one entity ({ translations }). The service performs the in-tenant
 *        existence check; a missing/foreign entity → not_found → 404.
 * PUT    /api/admin/translations — manual override upsert; returns the upserted
 *        row { locale, field, text, source, updatedAt }. A locale not in the
 *        tenant's settings.locales → validation → 400.
 * DELETE /api/admin/translations — revert one manual override to machine.
 * Thin per CLAUDE.md: requireTenant() → zod (in the core service) → JSON.
 */
import {
  deleteTranslation,
  listEntityTranslations,
  putManualTranslation,
  translationEntityTypeSchema,
} from "@chaty/core";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "../../../../lib/guard";
import { readJsonBody, withRouteErrors } from "../products/_lib";

const listQuerySchema = z.strictObject({
  entityType: translationEntityTypeSchema,
  entityId: z.uuid(),
});

export async function GET(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const params = request.nextUrl.searchParams;
    const { entityType, entityId } = listQuerySchema.parse({
      entityType: params.get("entityType") ?? undefined,
      entityId: params.get("entityId") ?? undefined,
    });
    return NextResponse.json({
      translations: await listEntityTranslations(tenant.id, entityType, entityId),
    });
  });
}

export async function PUT(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    return NextResponse.json(await putManualTranslation(tenant.id, body));
  });
}

export async function DELETE(request: NextRequest): Promise<Response> {
  return withRouteErrors(async () => {
    const { tenant } = await requireTenant();
    const body = await readJsonBody(request);
    const removed = await deleteTranslation(tenant.id, body);
    return NextResponse.json({ ok: true, removed });
  });
}
