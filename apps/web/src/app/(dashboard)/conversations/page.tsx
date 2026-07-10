import type { Metadata } from "next";

import { ConversationsClient } from "@/components/conversations/conversations-client";

export const metadata: Metadata = { title: "Conversations" };

export default function ConversationsPage() {
  return <ConversationsClient />;
}
