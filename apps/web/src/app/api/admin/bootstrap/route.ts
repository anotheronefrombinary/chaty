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
 * Race-proof: createTenantForUser({ maxWorkspaces: 1 }) serializes concurrent
 * first-bootstraps on a per-user advisory lock — the loser gets 409 with the
 * winner's tenant.
 *
 * §10 wk6 anti-abuse: public signup + a credit-free playground on the internal
 * LiteLLM key is an unbounded platform-cost vector, so provisioning is gated by
 * bootstrapAntiAbuse() — a per-IP rate limit (durable rate_counters) plus a
 * Cloudflare Turnstile check that arms itself the moment TURNSTILE_SECRET_KEY is
 * set. EMAIL-VERIFIED signup is DEFERRED (no email provider yet, §17.4); when the
 * provider lands, gate provisioning on session.user.emailVerified here too.
 */
import {
  createTenantForUser,
  currencySchema,
  resolveTenantForUser,
  toTenantProfile,
  WorkspaceLimitError,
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
import { rateLimiter } from "../../../../lib/chat/rate-limit";
import { verifyTurnstile } from "../../../../lib/chat/turnstile";
import { bootstrapAntiAbuse } from "./_guard";

const bootstrapSchema = z.strictObject({
  businessName: z.string().trim().min(1).max(120),
  currency: currencySchema,
  /**
   * §10 wk6: Cloudflare Turnstile solution. Verified server-side ONLY when
   * TURNSTILE_SECRET_KEY is set (currently empty → skipped, but wired). Kept in
   * the strict schema so a token is accepted, never rejected as an extra field.
   */
  turnstileToken: z.string().min(1).max(4096).optional(),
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

    // §10 wk6 anti-abuse: per-IP provisioning cap + Turnstile (when configured),
    // before any tenant/key is created.
    const blocked = await bootstrapAntiAbuse(request.headers, parsed.data.turnstileToken, {
      rateLimiter,
      verifyTurnstile,
      env: process.env,
    });
    if (blocked) return blocked;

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

    let tenant;
    try {
      tenant = await createTenantForUser(
        user.id,
        {
          name: parsed.data.businessName,
          currency: parsed.data.currency,
        },
        {
          provisionKey: (tenantId) => ensureTenantKey(tenantId),
          // Bootstrap provisions the FIRST workspace only (additional
          // workspaces go through POST /api/admin/workspaces). maxWorkspaces:1
          // is also the race-proof replacement for the pre-v1.2 unique index:
          // two racing first-bootstraps serialize on the per-user advisory
          // lock and the loser lands in the catch below.
          maxWorkspaces: 1,
        },
      );
    } catch (error) {
      if (error instanceof WorkspaceLimitError) {
        const raced = await resolveTenantForUser(user.id);
        return NextResponse.json(
          {
            error: "already_provisioned",
            message: "This account already has a workspace.",
            ...(raced ? { tenant: toTenantProfile(raced.tenant) } : {}),
          },
          { status: 409 },
        );
      }
      throw error;
    }
    return NextResponse.json(
      { tenant: toTenantProfile(tenant), role: "owner" },
      { status: 201 },
    );
  } catch (error) {
    return guardResponse(error);
  }
}
