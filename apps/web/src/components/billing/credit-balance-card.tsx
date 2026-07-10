"use client";

import * as React from "react";
import { Coins } from "lucide-react";

import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { creditBalanceLevel, formatCredits } from "@/lib/billing";
import { cn } from "@/lib/utils";

interface CreditBalanceCardProps {
  balance: number | undefined;
  creditsPurchased: number | undefined;
  isLoading: boolean;
  /** Optional CTA rendered beside the number (a Buy/Top-up button). */
  action?: React.ReactNode;
  /** Sub-line under the number (e.g. lifetime purchased). */
  hint?: React.ReactNode;
}

/**
 * The headline credit balance (SPEC §15.2 — "credit balance (big)"). Shared by
 * the Billing page and the Overview dashboard. The number tints with the
 * §5.5 level so an empty/low balance reads at a glance.
 */
export function CreditBalanceCard({
  balance,
  creditsPurchased,
  isLoading,
  action,
  hint,
}: CreditBalanceCardProps) {
  const level =
    balance === undefined
      ? "ok"
      : creditBalanceLevel({
          balance,
          creditsPurchased: creditsPurchased ?? 0,
        });

  return (
    <Card className="flex flex-wrap items-center justify-between gap-4 p-6">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Coins className="size-4" aria-hidden />
          Credit balance
        </div>
        {isLoading || balance === undefined ? (
          <Skeleton className="mt-2 h-10 w-40" />
        ) : (
          <div className="mt-1 flex items-baseline gap-2">
            <span
              className={cn(
                "text-4xl font-semibold tracking-tight tabular-nums",
                level === "empty" && "text-destructive",
                level === "low" && "text-warning-foreground",
              )}
            >
              {formatCredits(balance)}
            </span>
            <span className="text-sm text-muted-foreground">
              credit{balance === 1 ? "" : "s"}
            </span>
          </div>
        )}
        {hint && !isLoading && (
          <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </Card>
  );
}
