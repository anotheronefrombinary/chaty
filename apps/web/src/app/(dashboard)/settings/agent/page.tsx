import type { Metadata } from "next";

import { AgentSettingsClient } from "@/components/agent-settings/agent-settings-client";

export const metadata: Metadata = { title: "Agent settings" };

export default function AgentSettingsPage() {
  return <AgentSettingsClient />;
}
