/**
 * PUT /api/admin/agent-settings — persona/tone, welcome message, suggested
 * questions, allowed domains, and the AI-disclosure toggle (SPEC §15.2 Agent
 * settings). The business-facts card writes through /api/admin/business-facts.
 *
 * Why a dedicated route (not the general /api/admin/tenant PATCH): that PATCH's
 * whitelist (@chaty/core tenantPatchSchema) is intentionally narrow — name +
 * currency/tone/welcome_message — and does NOT run the §16.3 instruction linter.
 * The agent-settings surface writes more agent-shaping keys and MUST lint the
 * persona/tone before saving. @chaty/core is frozen for this milestone, so this
 * route carries its OWN strict field whitelist (the §5.4 mass-assignment guard —
 * z.strictObject rejects any other key, so credit_balance / litellm_key / model
 * / public_key are unreachable) and persists inside withTenant, mirroring
 * updateTenantProfile's PK-targeted settings upsert exactly.
 *
 * §16.3 instruction hierarchy: tenant instructions sit BELOW the platform
 * constitution and can never override it. lintTenantInstructions runs on the
 * persona/tone at save time; a contradicting instruction ("always say it's in
 * stock") is refused with the reason surfaced inline (422 instruction_rejected).
 * The linter runs its deterministic keyword gate only (no model): under
 * MODEL_PROVIDER=mock the scripted model cannot classify contradictions, and the
 * cheap-model semantic pass expects a LanguageModelV2 while the litellm provider
 * emits a V4 model — the runtime constitution + §16.4 output guards remain the
 * real enforcement regardless.
 */
import { lintTenantInstructions } from "@chaty/agent";
import { tenants, withTenant } from "@chaty/db";
import { toTenantProfile, type Tenant } from "@chaty/core/tenants";
import { NextResponse } from "next/server";
import { z } from "zod";
import { GuardError, guardResponse, requireTenant } from "@/lib/guard";

/** A host-like token: shop.example.com, *.example.com, localhost:3000. */
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9.:*-]+$/, "Use a domain like shop.example.com");

// strict: an unknown top-level key (a smuggled credit_balance / model / etc.)
// is rejected loudly, not silently stripped — the §5.4 mass-assignment guard.
const bodySchema = z.strictObject({
  /** Business description → prompt "About the business" block (§16.1). */
  about: z.string().trim().max(2000).optional(),
  /** Persona / tone / extra guidance — the §16.3 linted "tenant instructions". */
  tone: z.string().trim().max(2000).optional(),
  /** Widget welcome message. */
  welcome_message: z.string().trim().max(1000).optional(),
  /** Widget starter chips (§14.3). */
  suggested_questions: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
  /** Widget domain lock + §16.4 link-guard allowlist (§14.1). */
  allowed_domains: z.array(domainSchema).max(20).optional(),
  /** Default-on AI disclosure (§14.3 / §13). */
  ai_disclosure: z.boolean().optional(),
});

type AgentSettingsPatch = z.infer<typeof bodySchema>;

/** Merge the whitelisted keys into tenant.settings, inside one withTenant tx. */
async function writeAgentSettings(
  tenantId: string,
  patch: Record<string, unknown>,
): Promise<Tenant> {
  const updated = await withTenant(tenantId, async (tx) => {
    const current = await tx.query.tenants.findFirst({
      where: (t, { eq }) => eq(t.id, tenantId),
    });
    if (!current) return null;

    const merged = {
      ...((current.settings ?? {}) as Record<string, unknown>),
      ...patch,
    };
    // PK-targeted upsert: the INSERT arm never runs (the id conflict always
    // fires); ON CONFLICT (id) DO UPDATE touches only `settings`, keyed on the
    // primary key (belt-and-suspenders predicate).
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
  if (!updated) throw new Error(`writeAgentSettings: tenant ${tenantId} not found`);
  return updated;
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const { tenant, role } = await requireTenant();
    if (role !== "owner") {
      throw new GuardError(
        403,
        "forbidden",
        "Only the workspace owner can change agent settings.",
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

    const parsed = bodySchema.safeParse(raw);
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

    const body: AgentSettingsPatch = parsed.data;
    const patch: Record<string, unknown> = {};
    if (body.about !== undefined) patch["about"] = body.about;
    if (body.tone !== undefined) patch["tone"] = body.tone;
    if (body.welcome_message !== undefined) patch["welcome_message"] = body.welcome_message;
    if (body.suggested_questions !== undefined) patch["suggested_questions"] = body.suggested_questions;
    if (body.allowed_domains !== undefined) patch["allowed_domains"] = body.allowed_domains;
    if (body.ai_disclosure !== undefined) patch["ai_disclosure"] = body.ai_disclosure;

    if (Object.keys(patch).length === 0) {
      return NextResponse.json(
        { error: "empty_patch", message: "Provide at least one field to update." },
        { status: 400 },
      );
    }

    // §16.3: lint the persona/tone against the platform constitution BEFORE
    // saving. A contradicting instruction is refused with its reason inline.
    if (typeof body.tone === "string" && body.tone.trim() !== "") {
      const verdict = await lintTenantInstructions(body.tone);
      if (!verdict.ok) {
        return NextResponse.json(
          { error: "instruction_rejected", field: "tone", message: verdict.reason },
          { status: 422 },
        );
      }
    }

    const updated = await writeAgentSettings(tenant.id, patch);
    return NextResponse.json({ tenant: toTenantProfile(updated), role });
  } catch (error) {
    return guardResponse(error);
  }
}
