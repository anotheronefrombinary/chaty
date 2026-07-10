/**
 * POST /api/admin/bootstrap — onboarding wizard step 1 (SPEC §15.2):
 * after better-auth signup (email + password) succeeds and the session cookie
 * is set, the wizard posts { businessName, currency } here to provision the
 * tenant (slug, public key, settings.{currency}, owner membership — one
 * transaction in @chaty/core/tenants).
 *
 * Chosen over a better-auth databaseHooks.user.create.after hook deliberately:
 * the hook only sees the created user — business name and currency would have
 * to be smuggled through signup additionalFields — and a provisioning failure
 * inside the hook would poison signup itself. A separate session-authed,
 * retryable endpoint keeps signup and provisioning independently recoverable.
 *
 * Idempotency: a user with an existing membership gets 409 + their tenant.
 * (Known gap, flagged in the build report: two perfectly concurrent first
 * calls could double-provision — a unique index on tenant_members(user_id)
 * in packages/db is the proper v1 "one tenant per user" backstop.)
 */
import {
  createTenantForUser,
  currencySchema,
  resolveTenantForUser,
  toTenantProfile,
} from "@chaty/core/tenants";
// §5.4: LiteLLM virtual-key provisioning port, injected at the composition root.
// ensureTenantKey is idempotent and NEVER throws — under MODEL_PROVIDER=mock (the
// current keyless state) it returns null instantly (no DB/network), leaving
// litellm_key null so the agent fails closed; it activates the moment the litellm
// provider + master key land, with zero further wiring.
import { ensureTenantKey } from "@chaty/agent/model";
import { NextResponse } from "next/server";
import { z } from "zod";
import { guardResponse, requireSession } from "../../../../lib/guard";

const bootstrapSchema = z.strictObject({
  businessName: z.string().trim().min(1).max(120),
  currency: currencySchema,
});

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { user } = await requireSession();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }

    const parsed = bootstrapSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "invalid_body",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    const existing = await resolveTenantForUser(user.id);
    if (existing) {
      return NextResponse.json(
        {
          error: "already_provisioned",
          message: "This account already has a workspace.",
          tenant: toTenantProfile(existing.tenant),
        },
        { status: 409 },
      );
    }

    const tenant = await createTenantForUser(
      user.id,
      {
        name: parsed.data.businessName,
        currency: parsed.data.currency,
      },
      { provisionKey: (tenantId) => ensureTenantKey(tenantId) },
    );
    return NextResponse.json(
      { tenant: toTenantProfile(tenant), role: "owner" },
      { status: 201 },
    );
  } catch (error) {
    return guardResponse(error);
  }
}
