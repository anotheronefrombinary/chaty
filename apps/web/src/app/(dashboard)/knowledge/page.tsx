import type { Metadata } from "next";

import { PlaceholderPage } from "@/components/dashboard/placeholder-page";

export const metadata: Metadata = { title: "Knowledge" };

export default function KnowledgePage() {
  return (
    <PlaceholderPage
      title="Knowledge"
      description="Everything your agent knows about your business."
      week={2}
      ships={[
        "Documents table: type, status, chunk count, last sync",
        "Add a website URL — sitemap-first crawl of up to 50 pages",
        "Upload PDFs or paste text / FAQs",
        "Per-document Refresh (re-crawl and re-embed)",
        "Preview of the FAQs generated from each document",
      ]}
    />
  );
}
