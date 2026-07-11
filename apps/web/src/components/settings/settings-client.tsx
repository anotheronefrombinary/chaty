"use client";

import { DangerZoneCard } from "@/components/settings/danger-zone-card";
import { ProfileCard } from "@/components/settings/profile-card";
import { WorkspaceKeyCard } from "@/components/settings/workspace-key-card";

/**
 * The Settings page (SPEC §15.2 "Settings — profile, public key, danger zone").
 * Replaces the stale week-6 placeholder. Each card owns its own query/mutation
 * (the tenant cache is shared under the ["tenant"] key with the rest of the
 * dashboard); non-owners see read-only / gated states per card.
 */
export function SettingsClient() {
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your profile, your workspace key, and the danger zone.
        </p>
      </div>

      <ProfileCard />
      <WorkspaceKeyCard />
      <DangerZoneCard />
    </div>
  );
}
