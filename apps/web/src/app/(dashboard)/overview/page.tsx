import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight } from "lucide-react";

import { PlaceholderPage } from "@/components/dashboard/placeholder-page";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Overview" };

export default function OverviewPage() {
  return (
    <PlaceholderPage
      title="Overview"
      description="Your agent's health at a glance."
      week={6}
      ships={[
        "Credit balance with a buy button",
        "Replies chart (7 / 30 days)",
        "Top questions your customers ask",
        "Unanswered questions — knowledge gaps to fix",
        "Recent handoffs",
        "Alert banners: low credits, failed syncs",
      ]}
    >
      <div className="mt-5 rounded-lg border border-border bg-muted/40 p-4 text-sm">
        <p className="font-medium">Start with your catalog</p>
        <p className="mt-1 text-muted-foreground">
          Products are live now — add them manually or import a CSV so your
          agent has something to sell.
        </p>
        <Link href="/products" className="mt-3 inline-block">
          <Button size="sm" variant="outline">
            Go to Products
            <ArrowRight aria-hidden />
          </Button>
        </Link>
      </div>
    </PlaceholderPage>
  );
}
