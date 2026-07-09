/**
 * Client helpers for the tenant endpoints delivered by the auth agent:
 *   GET  /api/admin/tenant     → { tenant, role }
 *   POST /api/admin/bootstrap  → provision workspace (onboarding step 1);
 *                                409 already_provisioned is treated as success.
 */
import type { TenantProfile } from "@chaty/core/tenants";

import { apiFetch, readApiError } from "@/lib/api";

export type { TenantProfile };

export interface TenantEnvelope {
  tenant: TenantProfile;
  role: string;
}

export function getTenant(): Promise<TenantEnvelope> {
  return apiFetch<TenantEnvelope>("/api/admin/tenant");
}

export interface BootstrapInput {
  businessName: string;
  currency: string;
}

/** Idempotent from the caller's view: an already-provisioned account resolves. */
export async function bootstrapTenant(
  input: BootstrapInput,
): Promise<TenantProfile> {
  const response = await fetch("/api/admin/bootstrap", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });

  if (response.status === 409) {
    const body = (await response.json()) as { tenant?: TenantProfile };
    if (body.tenant) return body.tenant;
  }
  if (!response.ok) throw await readApiError(response);

  const body = (await response.json()) as { tenant: TenantProfile };
  return body.tenant;
}
