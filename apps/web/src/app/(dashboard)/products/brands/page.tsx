import type { Metadata } from "next";

import { BrandsClient } from "@/components/brands/brands-client";

export const metadata: Metadata = { title: "Brands" };

export default function BrandsPage() {
  return <BrandsClient />;
}
