"use client";

import * as React from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Info, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  formatCredits,
  formatPackPrice,
  formatPerCreditPrice,
  listCreditPacks,
  startCheckout,
  type CreditPack,
} from "@/lib/billing";
import { cn } from "@/lib/utils";

/** Middle pack reads as the recommended default. */
const HIGHLIGHT_INDEX = 1;

export function CreditPacks() {
  const packsQuery = useQuery({
    queryKey: ["credit-packs"],
    queryFn: listCreditPacks,
    staleTime: 5 * 60_000,
  });

  // When Stripe isn't wired on this box (STRIPE_SECRET_KEY empty → 503), we
  // surface a calm "contact us" state instead of an error toast.
  const [notConfigured, setNotConfigured] = React.useState<string | null>(null);

  const checkout = useMutation({
    mutationFn: startCheckout,
    onSuccess: (outcome) => {
      if (outcome.status === "redirect") {
        // Hand off to Stripe Checkout (full-page redirect).
        window.location.assign(outcome.url);
      } else {
        setNotConfigured(outcome.message);
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not start checkout.",
      );
    },
  });

  const pendingPackId = checkout.isPending
    ? (checkout.variables as string | undefined)
    : undefined;

  if (packsQuery.isError) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
          <p className="text-sm text-destructive">
            {packsQuery.error instanceof Error
              ? packsQuery.error.message
              : "Could not load credit packs."}
          </p>
          <Button variant="outline" onClick={() => void packsQuery.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {packsQuery.isPending
          ? Array.from({ length: 3 }, (_, i) => (
              <Card key={i} className="p-6">
                <Skeleton className="h-6 w-24" />
                <Skeleton className="mt-3 h-9 w-28" />
                <Skeleton className="mt-6 h-9 w-full" />
              </Card>
            ))
          : packsQuery.data.map((pack, i) => (
              <PackCard
                key={pack.id}
                pack={pack}
                highlighted={i === HIGHLIGHT_INDEX}
                pending={pendingPackId === pack.id}
                disabled={checkout.isPending}
                onBuy={() => {
                  setNotConfigured(null);
                  checkout.mutate(pack.id);
                }}
              />
            ))}
      </div>

      {notConfigured && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/50 px-4 py-3 text-sm"
        >
          <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 text-muted-foreground">
            Card payments aren't switched on for this workspace yet — reach out to{" "}
            <a
              href="mailto:billing@chaty.ge"
              className="font-medium text-foreground underline underline-offset-4"
            >
              billing@chaty.ge
            </a>{" "}
            and we'll top you up.
          </span>
        </div>
      )}
    </div>
  );
}

interface PackCardProps {
  pack: CreditPack;
  highlighted: boolean;
  pending: boolean;
  disabled: boolean;
  onBuy: () => void;
}

function PackCard({ pack, highlighted, pending, disabled, onBuy }: PackCardProps) {
  return (
    <Card
      className={cn(
        "relative flex flex-col p-6",
        highlighted && "border-primary ring-1 ring-primary/30",
      )}
    >
      {highlighted && (
        <span className="absolute -top-2.5 left-6 rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground">
          Most popular
        </span>
      )}
      <p className="text-sm font-medium text-muted-foreground">{pack.label}</p>
      <div className="mt-1 flex items-baseline gap-1.5">
        <span className="text-3xl font-semibold tracking-tight tabular-nums">
          {formatPackPrice(pack)}
        </span>
      </div>
      <ul className="mt-4 flex flex-1 flex-col gap-2 text-sm">
        <li className="flex items-center gap-2">
          <Check className="size-4 shrink-0 text-success" aria-hidden />
          <span>
            <span className="font-medium tabular-nums">
              {formatCredits(pack.credits)}
            </span>{" "}
            AI replies
          </span>
        </li>
        <li className="flex items-center gap-2">
          <Check className="size-4 shrink-0 text-success" aria-hidden />
          <span className="text-muted-foreground">
            {formatPerCreditPrice(pack)}
          </span>
        </li>
      </ul>
      <Button
        className="mt-6 w-full"
        variant={highlighted ? "default" : "outline"}
        disabled={disabled}
        onClick={onBuy}
      >
        {pending && <Loader2 className="animate-spin" aria-hidden />}
        {pending ? "Starting checkout…" : "Buy credits"}
      </Button>
    </Card>
  );
}
