/**
 * Client contract for the Integrations surface (SPEC §11.3 / §14.4 / §15.2). The
 * ONLY module in apps/web that talks to /api/admin/integrations*. Types declared
 * locally so the browser bundle never chains into the pg-backed server modules.
 */
import { apiFetch } from "@/lib/api";

export interface NotificationRoute {
  id: string;
  event: string;
  channel: string;
  target: Record<string, unknown>;
  createdAt: string | null;
}

export interface IntegrationsStatus {
  telegram: {
    botUsername: string | null;
    configured: boolean;
    webhookSecretSet: boolean;
    routes: NotificationRoute[];
  };
  sheets: {
    serviceAccountEmail: string | null;
    configured: boolean;
    routes: NotificationRoute[];
  };
  email: { routes: NotificationRoute[] };
}

export interface MintLinkResult {
  nonce: string;
  deepLink: string | null;
  expiresAt: string;
}

export const NOTIFY_EVENTS = ["new_order", "handoff", "low_credits"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

export function getIntegrations(): Promise<IntegrationsStatus> {
  return apiFetch<IntegrationsStatus>("/api/admin/integrations");
}

export function mintTelegramLink(): Promise<MintLinkResult> {
  return apiFetch<MintLinkResult>("/api/admin/integrations/telegram/link", { method: "POST" });
}

export function upsertRoute(input: {
  event: NotifyEvent;
  channel: "telegram" | "email" | "sheets";
  target: Record<string, unknown>;
}): Promise<NotificationRoute> {
  return apiFetch<NotificationRoute>("/api/admin/integrations/routes", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function deleteRoute(id: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(`/api/admin/integrations/routes/${id}`, { method: "DELETE" });
}

export function connectSheets(input: {
  spreadsheet: string;
  sheetName?: string;
  events?: NotifyEvent[];
}): Promise<{ spreadsheetId: string; routes: NotificationRoute[] }> {
  return apiFetch("/api/admin/integrations/sheets", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function disconnectSheets(): Promise<{ ok: true; removed: number }> {
  return apiFetch("/api/admin/integrations/sheets", { method: "DELETE" });
}
