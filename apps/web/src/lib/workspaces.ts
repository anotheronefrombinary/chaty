/**
 * Client helpers for the v1.2 multi-workspace endpoints:
 *   GET  /api/admin/workspaces        → { workspaces: [{ tenant, role, active }] }
 *   POST /api/admin/workspaces        → create + activate a new workspace
 *   POST /api/admin/workspaces/switch → activate an existing workspace
 *
 * After ANY successful switch/create the caller MUST treat every cached
 * tenant-scoped query as invalid: queryClient.clear() + router.refresh().
 */
import type { TenantProfile } from "@chaty/core/tenants";

import { apiFetch } from "@/lib/api";

export interface WorkspaceEntry {
  tenant: TenantProfile;
  role: string;
  active: boolean;
}

export function listWorkspaces(): Promise<{ workspaces: WorkspaceEntry[] }> {
  return apiFetch<{ workspaces: WorkspaceEntry[] }>("/api/admin/workspaces");
}

export function switchWorkspace(
  tenantId: string,
): Promise<{ tenant: TenantProfile; role: string }> {
  return apiFetch("/api/admin/workspaces/switch", {
    method: "POST",
    body: JSON.stringify({ tenantId }),
  });
}

export interface CreateWorkspaceInput {
  businessName: string;
  currency: string;
}

export function createWorkspace(
  input: CreateWorkspaceInput,
): Promise<{ tenant: TenantProfile; role: string }> {
  return apiFetch("/api/admin/workspaces", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/**
 * Cross-tab invalidation. The active-workspace cookie is shared by every tab,
 * so after a switch/create all OTHER dashboard tabs must reload — otherwise
 * they keep rendering the old workspace while their requests hit the new one.
 * (BroadcastChannel does not deliver to the posting tab; the switching tab
 * navigates with a full page load anyway.)
 */
const WORKSPACE_CHANNEL = "chaty:workspace";

export function announceWorkspaceChange(): void {
  try {
    const channel = new BroadcastChannel(WORKSPACE_CHANNEL);
    channel.postMessage("changed");
    channel.close();
  } catch {
    // BroadcastChannel unavailable — the X-Chaty-Workspace 409 belt still
    // catches any stale-tab write server-side.
  }
}

/** Subscribe to switches made in other tabs; returns an unsubscribe fn. */
export function onWorkspaceChange(callback: () => void): () => void {
  try {
    const channel = new BroadcastChannel(WORKSPACE_CHANNEL);
    channel.onmessage = () => callback();
    return () => channel.close();
  } catch {
    return () => {};
  }
}
