import type { Metadata } from "next";

import { PlaceholderPage } from "@/components/dashboard/placeholder-page";

export const metadata: Metadata = { title: "Billing" };

export default function BillingPage() {
  return (
    <PlaceholderPage
      title="Billing"
      description="Credits, usage and payments."
      week={5}
      ships={[
        "Live credit balance",
        "Credit packs checkout via Stripe",
        "Ledger history — every top-up and deduction",
        "Graceful degradation when the balance hits zero",
        "Plans, entitlements and invoices arrive in phase 4",
      ]}
    />
  );
}
