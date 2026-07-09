import type { Metadata } from "next";

import { KnowledgeClient } from "@/components/knowledge/knowledge-client";

export const metadata: Metadata = { title: "Knowledge" };

export default function KnowledgePage() {
  return <KnowledgeClient />;
}
