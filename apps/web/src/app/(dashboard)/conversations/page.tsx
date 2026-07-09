import type { Metadata } from "next";

import { PlaceholderPage } from "@/components/dashboard/placeholder-page";

export const metadata: Metadata = { title: "Conversations" };

export default function ConversationsPage() {
  return (
    <PlaceholderPage
      title="Conversations"
      description="Every chat your agent has — and the ones that need you."
      week={6}
      ships={[
        "List with status filters: ai / human / handoff / closed",
        "Unread badges and full-text search",
        "Transcript pane with collapsible tool calls",
        "Take over / hand back (phase 2 adds live takeover push)",
        "Customer sidebar: profile, memory summary, past orders",
      ]}
    />
  );
}
