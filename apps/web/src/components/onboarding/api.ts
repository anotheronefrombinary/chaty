/**
 * Client contract for the onboarding wizard (SPEC §15.2). The wizard drives
 * several EXISTING admin endpoints (documents, agent-settings, business-facts,
 * products, tenant) and one dedicated write path for its own progress/completion
 * state (/api/admin/onboarding). Reads of the current state come from the tenant
 * profile (GET /api/admin/tenant) so there is a single source of truth.
 */
import { apiFetch } from "@/lib/api";
import type { TenantProfile } from "@chaty/core/tenants";

export const ONBOARDING_STEPS = 5;

export interface OnboardingState {
  onboarded: boolean;
  /** Furthest step reached, 0-based (0..4). */
  step: number;
}

/** Derive onboarding state from a tenant profile's settings bag (pure). */
export function readOnboardingState(
  tenant: Pick<TenantProfile, "settings"> | null | undefined,
): OnboardingState {
  const settings = (tenant?.settings ?? {}) as Record<string, unknown>;
  const raw = (settings.onboarding ?? {}) as Record<string, unknown>;
  const step =
    typeof raw.step === "number" && Number.isInteger(raw.step)
      ? Math.min(ONBOARDING_STEPS - 1, Math.max(0, raw.step))
      : 0;
  return { onboarded: settings.onboarded === true, step };
}

/** Persist wizard progress and/or completion (owner-only, server-enforced). */
export function saveOnboarding(patch: {
  step?: number;
  completed?: boolean;
}): Promise<{ tenant: TenantProfile; onboarding: OnboardingState }> {
  return apiFetch<{ tenant: TenantProfile; onboarding: OnboardingState }>(
    "/api/admin/onboarding",
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}

/** Update the tenant name / default currency (the §5.4-whitelisted PATCH). */
export function saveBusinessBasics(patch: {
  name?: string;
  currency?: string;
}): Promise<{ tenant: TenantProfile }> {
  const body: { name?: string; settings?: { currency?: string } } = {};
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.currency !== undefined) body.settings = { currency: patch.currency };
  return apiFetch<{ tenant: TenantProfile }>("/api/admin/tenant", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}
