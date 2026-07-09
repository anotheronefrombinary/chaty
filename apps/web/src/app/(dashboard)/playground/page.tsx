import type { Metadata } from "next";

import { PlaceholderPage } from "@/components/dashboard/placeholder-page";

export const metadata: Metadata = { title: "Playground" };

export default function PlaygroundPage() {
  return (
    <PlaceholderPage
      title="Playground"
      description="Test your agent before your customers do."
      week={3}
      ships={[
        "Chat with your agent exactly as customers will",
        "“Why this answer” panel: rewritten query, retrieved chunks with scores",
        "Tool calls with their inputs and results",
        "Per-reply cost breakdown",
      ]}
    />
  );
}
