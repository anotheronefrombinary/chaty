import type { Metadata } from "next";

import { PlaceholderPage } from "@/components/dashboard/placeholder-page";

export const metadata: Metadata = { title: "Settings" };

export default function SettingsPage() {
  return (
    <PlaceholderPage
      title="Settings"
      description="Your workspace, profile and keys."
      week={6}
      ships={[
        "Profile and workspace details",
        "Widget public key and embed snippet",
        "Agent persona, tone and business-facts card (with the week-3 agent)",
        "Danger zone: pause agent, delete workspace",
        "Team members arrive with multi-seat support later",
      ]}
    />
  );
}
