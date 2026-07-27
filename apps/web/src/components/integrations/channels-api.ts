/**
 * Client contract for the customer-channel connections (SPEC §11.1 / §15.2). The
 * ONLY module in apps/web that talks to /api/admin/channels*. Types declared
 * locally so the browser bundle never chains into the pg-backed server modules.
 * Credentials are never in flight here — the server returns only public handles.
 */
import { apiFetch } from "@/lib/api";

export const CHANNEL_PLATFORMS = ["telegram", "whatsapp", "messenger", "instagram"] as const;
export type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];

export interface ChannelConnection {
  id: string;
  platform: ChannelPlatform;
  externalRef: string | null;
  status: string;
  dormant: boolean;
  createdAt: string | null;
}

export type ConnectChannelInput =
  | { platform: "telegram"; botToken: string }
  | { platform: "whatsapp"; accessToken: string; phoneNumberId: string }
  | { platform: "messenger"; pageId: string; pageAccessToken: string }
  | { platform: "instagram"; pageId: string; pageAccessToken: string; igId: string };

export function getChannels(): Promise<{ items: ChannelConnection[] }> {
  return apiFetch<{ items: ChannelConnection[] }>("/api/admin/channels");
}

export function connectChannel(input: ConnectChannelInput): Promise<ChannelConnection> {
  return apiFetch<ChannelConnection>("/api/admin/channels", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export type MetaPlatformGroup = "meta" | "whatsapp";

/**
 * SP1 Embedded Signup completion: the short-lived `code` (+ WhatsApp
 * waba_id/phone_number_id) the Meta JS SDK returns client-side. Exchanged
 * server-side for long-lived tokens — the app secret never reaches the browser.
 */
export interface ConnectMetaInput {
  platformGroup: MetaPlatformGroup;
  code: string;
  wabaId?: string;
  phoneNumberId?: string;
}

export function connectMeta(input: ConnectMetaInput): Promise<{ items: ChannelConnection[] }> {
  return apiFetch<{ items: ChannelConnection[] }>("/api/admin/channels/meta/connect", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function disconnectChannel(id: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(`/api/admin/channels/${id}`, { method: "DELETE" });
}
