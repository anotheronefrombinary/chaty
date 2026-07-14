/**
 * Client contract for the Settings + Agent-settings surfaces (SPEC §15.2).
 *
 * Types are declared locally / imported type-only so the browser bundle never
 * chains into the pg-backed @chaty/core or @/lib/widget barrels (same discipline
 * as components/agent-settings/api.ts and components/onboarding/step-embed.tsx).
 */
import { apiFetch } from "@/lib/api";
import type { TenantProfile } from "@chaty/core/tenants";

export type { TenantProfile };

export interface TenantEnvelope {
  tenant: TenantProfile;
  role: string;
}

// --- Profile (better-auth identity) ----------------------------------------

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: string | null;
}

export interface ProfileEnvelope {
  user: UserProfile;
  /** Whether the CALLER is a platform admin — drives the Admin panel link. */
  platformAdmin: boolean;
}

export function getProfile(): Promise<ProfileEnvelope> {
  return apiFetch<ProfileEnvelope>("/api/admin/profile");
}

export function saveProfile(name: string): Promise<ProfileEnvelope> {
  return apiFetch<ProfileEnvelope>("/api/admin/profile", {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

// --- Workspace name (existing /api/admin/tenant PATCH) ----------------------

export function saveWorkspaceName(name: string): Promise<TenantEnvelope> {
  return apiFetch<TenantEnvelope>("/api/admin/tenant", {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

// --- Widget public key (danger: rotate) -------------------------------------

export interface EmbedInfo {
  publicKey: string;
  scriptUrl: string;
  iframeUrl: string;
  snippet: string;
}

export function regenerateWidgetKey(): Promise<{
  tenant: TenantProfile;
  embed: EmbedInfo;
}> {
  return apiFetch<{ tenant: TenantProfile; embed: EmbedInfo }>(
    "/api/admin/widget-settings/regenerate-key",
    { method: "POST" },
  );
}

// --- Danger zone: pause / resume the agent ----------------------------------

export function setAgentPaused(paused: boolean): Promise<TenantEnvelope> {
  return apiFetch<TenantEnvelope>("/api/admin/agent-settings/pause", {
    method: "POST",
    body: JSON.stringify({ paused }),
  });
}

// --- Widget appearance (existing /api/admin/widget-settings) ----------------

export type LauncherPosition = "bottom-right" | "bottom-left";

export interface PublicWidgetConfig {
  name: string;
  brandColor: string;
  welcomeMessage: string;
  aiDisclosure: boolean;
  disclosureText: string;
  suggestedQuestions: string[];
  launcherPosition: LauncherPosition;
  locale?: string;
  uploadsEnabled?: boolean;
}

export interface WidgetSettingsResponse {
  widget: PublicWidgetConfig;
  allowedDomains: string[];
  embed: EmbedInfo;
}

/** Only the appearance keys the editor writes; server whitelist rejects others. */
export interface WidgetAppearancePatch {
  brand_color?: string;
  launcher_position?: LauncherPosition;
  disclosure_text?: string;
}

export function getWidgetSettings(): Promise<WidgetSettingsResponse> {
  return apiFetch<WidgetSettingsResponse>("/api/admin/widget-settings");
}

export function saveWidgetSettings(
  patch: WidgetAppearancePatch,
): Promise<WidgetSettingsResponse> {
  return apiFetch<WidgetSettingsResponse>("/api/admin/widget-settings", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

// --- Handoff guidance -------------------------------------------------------

export function saveHandoffGuidance(guidance: string): Promise<TenantEnvelope> {
  return apiFetch<TenantEnvelope>("/api/admin/agent-settings/handoff", {
    method: "PUT",
    body: JSON.stringify({ guidance }),
  });
}

// --- Notification routes (existing /api/admin/integrations/routes) ----------

export interface NotificationRouteView {
  id: string;
  event: string;
  channel: string;
  target: Record<string, unknown>;
  createdAt: string | null;
}

export function listNotificationRoutes(): Promise<NotificationRouteView[]> {
  return apiFetch<{ items: NotificationRouteView[] }>(
    "/api/admin/integrations/routes",
  ).then((r) => r.items);
}

export function upsertNotificationRoute(input: {
  event: "handoff" | "new_order" | "low_credits";
  channel: "telegram" | "email" | "sheets";
  target: Record<string, unknown>;
}): Promise<NotificationRouteView> {
  return apiFetch<NotificationRouteView>("/api/admin/integrations/routes", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function deleteNotificationRoute(id: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/admin/integrations/routes/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}
