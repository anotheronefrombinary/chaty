/**
 * Client contract for the catalog connections (SPEC §11.2 / §15.2). The ONLY
 * module in apps/web that talks to /api/admin/catalog*. Types declared locally so
 * the browser bundle never chains into the pg-backed server modules. The server
 * returns only a masked, secret-free credential hint — never a raw secret.
 */
import { apiFetch } from "@/lib/api";

export const CATALOG_PLATFORMS = ["woocommerce", "shopify", "cscart"] as const;
export type CatalogPlatform = (typeof CATALOG_PLATFORMS)[number];

export interface CatalogConnection {
  id: string;
  platform: CatalogPlatform;
  status: string;
  currency: string | null;
  lastSyncAt: string | null;
  createdAt: string | null;
  credentialHint: Record<string, string>;
}

export type ConnectCatalogInput =
  | { platform: "woocommerce"; storeUrl: string; consumerKey: string; consumerSecret: string }
  | { platform: "shopify"; shop: string; accessToken: string }
  | { platform: "cscart"; storeUrl: string; adminEmail: string; apiKey: string };

export function getCatalog(): Promise<{ items: CatalogConnection[] }> {
  return apiFetch<{ items: CatalogConnection[] }>("/api/admin/catalog");
}

export function connectCatalog(
  input: ConnectCatalogInput,
): Promise<{ id: string; platform: CatalogPlatform }> {
  return apiFetch("/api/admin/catalog", { method: "POST", body: JSON.stringify(input) });
}

export function disconnectCatalog(id: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(`/api/admin/catalog/${id}`, { method: "DELETE" });
}

export function syncCatalogNow(
  id: string,
): Promise<{ ok: true; enqueued: true; jobId: string | null; platform: CatalogPlatform }> {
  return apiFetch(`/api/admin/catalog/${id}/sync`, { method: "POST" });
}
