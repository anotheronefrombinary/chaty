import type { Metadata } from "next";
import { Suspense } from "react";

import { OrdersClient } from "@/components/orders/orders-client";

export const metadata: Metadata = { title: "Orders" };

// OrdersClient reads ?id= via useSearchParams for deep-linkable drawers, so it
// must sit under a Suspense boundary (Next 16 App Router requirement).
export default function OrdersPage() {
  return (
    <Suspense fallback={null}>
      <OrdersClient />
    </Suspense>
  );
}
