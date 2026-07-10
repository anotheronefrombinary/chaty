/**
 * GET  /api/admin/onboarding — the wizard's resumable progress + completion.
 * PATCH /api/admin/onboarding — advance the step / mark the wizard complete.
 *
 * SPEC §15.2: the onboarding wizard is "resumable; marks completion on the
 * tenant (settings.onboarded)". No existing settings whitelist accepts these
 * keys — the tenant PATCH (@chaty/core tenantPatchSchema), agent-settings, and
 * widget-settings routes each own a DIFFERENT, strict slice — and @chaty/core is
 * frozen for this milestone. So this is a dedicated slice-route, exactly like
 * agent-settings / widget-settings: its OWN strict whitelist (§5.4
 * mass-assignment guard — z.strictObject rejects any other key, so
 * credit_balance / litellm_key / public_key / model stay unreachable), writing
 * only `settings.onboarding` (progress) and `settings.onboarded` (completion)
 * via a PK-targeted upsert inside withTenant that preserves every unrelated
 * settings key (currency, tone, about, business facts …).
 *
 * Reads of onboarded state elsewhere (the first-login gate, the resume banner,
 * the wizard's initial step) come from GET /api/admin/tenant — this endpoint is
 * the WRITE path plus a convenience GET.
 */
import { tenants, withTenant } from "@chaty/db";
import { toTenantProfile, type Tenant } from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";

/** The wizard has 5 steps (0..4). Progress is a single "furthest reached" index. */
const patchSchema = z
  .strictObject({
    step: z.number().int().min(0).max(4).optional(),
    completed: z.boolean().optional(),
  })
  .refine((b) => b.step !== undefined || b.completed !== undefined, {
    message: "Provide `step` and/or `completed`.",
  });

interface OnboardingState {
  onboarded: boolean;
  step: number;
  updatedAt: string | null;
  completedAt: string | null;
}

function readOnboarding(settings: unknown): OnboardingState {
  const s = (settings ?? {}) as Record<string, unknown>;
  const raw = (s.onboarding ?? {}) as Record<string, unknown>;
  const step =
    typeof raw.step === "number" && Number.isInteger(raw.step)
      ? Math.min(4, Math.max(0, raw.step))
      : 0;
  return {
    onboarded: s.onboarded === true,
    step,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    completedAt: typeof raw.completedAt === "string" ? raw.completedAt : null,
  };
}

export async function GET(): Promise<Response> {
  try {
    const { tenant } = await requireTenant();
    return NextResponse.json(readOnboarding(tenant.settings));
  } catch (error) {
    return guardResponse(error);
  }
}

/** Merge the onboarding slice into tenant.settings, inside one withTenant tx. */
async function writeOnboarding(
  tenantId: string,
  patch: z.infer<typeof patchSchema>,
): Promise<Tenant> {
  const updated = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tenantId),
    });
    if (!current) return null;

    const settings = (current.settings ?? {}) as Record<string, unknown>;
    const prev = (settings.onboarding ?? {}) as Record<string, unknown>;
    const nowIso = new Date().toISOString();

    const prevStep =
      typeof prev.step === "number" && Number.isInteger(prev.step) ? prev.step : 0;
    // Progress only moves forward — a resume never rewinds a further-along wizard.
    const nextStep =
      patch.step !== undefined ? Math.max(prevStep, patch.step) : prevStep;

    const onboarding: Record<string, unknown> = {
      ...prev,
      step: nextStep,
      updatedAt: nowIso,
      ...(patch.completed ? { completedAt: nowIso } : {}),
    };
    const merged: Record<string, unknown> = {
      ...settings,
      onboarding,
      ...(patch.completed ? { onboarded: true } : {}),
    };

    // PK-targeted upsert: the INSERT arm never runs (id conflict always fires);
    // ON CONFLICT (id) DO UPDATE touches only `settings`, keyed on the PK.
    const [row] = await tx
      .insert(tenants)
      .values({
        id: current.id,
        name: current.name,
        slug: current.slug,
        publicKey: current.publicKey,
        settings: current.settings,
      })
      .onConflictDoUpdate({ target: tenants.id, set: { settings: merged } })
      .returning();
    return row ?? null;
  });
  if (!updated) {
    throw new Error(`writeOnboarding: tenant ${tenantId} not found`);
  }
  return updated;
}

export async function PATCH(request: Request): Promise<Response> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can change onboarding.",
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Request body must be JSON." },
        { status: 400 },
      );
    }

    const parsed = patchSchema.safeParse(body);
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

    const updated = await writeOnboarding(tenant.id, parsed.data);
    return NextResponse.json({
      tenant: toTenantProfile(updated),
      onboarding: readOnboarding(updated.settings),
    });
  } catch (error) {
    return guardResponse(error);
  }
}
