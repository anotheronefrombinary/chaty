"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { FileSpreadsheet, Package, Plus } from "lucide-react";

import { CsvImportDialog } from "@/components/products/csv-import-dialog";
import { ProductFormDialog } from "@/components/products/product-form-dialog";
import { Button } from "@/components/ui/button";
import { listProducts } from "@/lib/products";
import { StepCard, StepFooter, type StepProps } from "./step-shared";

export function StepProducts({ onContinue, onBack }: StepProps) {
  const [csvOpen, setCsvOpen] = React.useState(false);
  const [formOpen, setFormOpen] = React.useState(false);

  const countQuery = useQuery({
    queryKey: ["products", { page: 1, pageSize: 1 }],
    queryFn: () => listProducts({ page: 1, pageSize: 1 }),
    staleTime: 5_000,
  });
  const count = countQuery.data?.total ?? 0;

  return (
    <StepCard
      title="Add your products"
      description="So your agent can quote real prices and recommend items. Import a spreadsheet, add a few by hand, or skip and do it later."
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => setCsvOpen(true)}
          className="flex flex-col items-start gap-1.5 rounded-lg border border-border p-4 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <FileSpreadsheet className="size-5 text-primary" aria-hidden />
          <span className="text-sm font-medium">Import CSV</span>
          <span className="text-xs text-muted-foreground">
            Map your columns and import your whole catalog at once.
          </span>
        </button>
        <button
          type="button"
          onClick={() => setFormOpen(true)}
          className="flex flex-col items-start gap-1.5 rounded-lg border border-border p-4 text-left transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Plus className="size-5 text-primary" aria-hidden />
          <span className="text-sm font-medium">Add manually</span>
          <span className="text-xs text-muted-foreground">
            Create one product with its options and prices.
          </span>
        </button>
      </div>

      <div className="flex items-center gap-2 rounded-lg bg-muted/40 px-3 py-2.5 text-sm">
        <Package className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="text-muted-foreground">
          {countQuery.isPending
            ? "Counting your products…"
            : count === 0
              ? "No products yet — that's fine, you can add them any time."
              : `${count} product${count === 1 ? "" : "s"} in your catalog.`}
        </span>
      </div>

      <StepFooter
        onBack={onBack}
        onSkip={onContinue}
        skipLabel="Skip for now"
        onPrimary={onContinue}
        primaryLabel="Continue"
      />

      <CsvImportDialog open={csvOpen} onOpenChange={setCsvOpen} />
      <ProductFormDialog open={formOpen} onOpenChange={setFormOpen} product={null} />
    </StepCard>
  );
}
