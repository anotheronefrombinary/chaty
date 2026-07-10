/**
 * Client contract for the Agent settings surface (§15.2):
 *   PUT    /api/admin/agent-settings     → persona/tone (linted), welcome,
 *                                           suggested questions, allowed domains,
 *                                           AI disclosure
 *   GET    /api/admin/tenant             → current settings (reused)
 *   GET/PUT/DELETE /api/admin/business-facts → the §16.1 business-facts card
 *
 * Types are declared locally / imported type-only so the client bundle never
 * chains into the pg-backed @chaty/core barrel.
 */
import { apiFetch } from "@/lib/api";
import type { TenantProfile } from "@chaty/core/tenants";

export type { TenantProfile };

export interface AgentSettingsPayload {
  about?: string;
  tone?: string;
  welcome_message?: string;
  suggested_questions?: string[];
  allowed_domains?: string[];
  ai_disclosure?: boolean;
}

export function saveAgentSettings(
  payload: AgentSettingsPayload,
): Promise<{ tenant: TenantProfile; role: string }> {
  return apiFetch<{ tenant: TenantProfile; role: string }>(
    "/api/admin/agent-settings",
    { method: "PUT", body: JSON.stringify(payload) },
  );
}

// --- Business facts (§16.1) -------------------------------------------------

export interface BusinessFact {
  key: string;
  value: unknown;
  updatedAt: string;
}

/** delivery_zones row shape (mirrors @chaty/core deliveryZoneSchema). */
export interface DeliveryZone {
  zone: string;
  fee: string;
  days: string;
  aliases?: string[];
}

export function listBusinessFacts(): Promise<BusinessFact[]> {
  return apiFetch<{ facts: BusinessFact[] }>("/api/admin/business-facts").then(
    (r) => r.facts,
  );
}

export function putBusinessFact(key: string, value: unknown): Promise<BusinessFact> {
  return apiFetch<{ fact: BusinessFact }>("/api/admin/business-facts", {
    method: "PUT",
    body: JSON.stringify({ key, value }),
  }).then((r) => r.fact);
}

export function deleteBusinessFact(key: string): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(
    `/api/admin/business-facts?key=${encodeURIComponent(key)}`,
    { method: "DELETE" },
  );
}
