import type { Metadata } from "next";

import { AgentSettingsClient } from "@/components/agent-settings/agent-settings-client";
import { HandoffRulesEditor } from "@/components/settings/handoff-rules-editor";
import { WidgetAppearanceEditor } from "@/components/settings/widget-appearance-editor";

export const metadata: Metadata = { title: "Agent settings" };

export default function AgentSettingsPage() {
  return (
    <div className="flex flex-col gap-10">
      <AgentSettingsClient />
      <HandoffRulesEditor />
      <WidgetAppearanceEditor />
    </div>
  );
}
