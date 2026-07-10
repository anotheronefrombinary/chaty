"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, Zap } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { creditBalanceLevel, formatCredits, getUsage } from "@/lib/billing";
import { cn } from "@/lib/utils";

/**
 * Persistent low-/zero-credit banner (SPEC §5.5). Mounted in the dashboard
 * layout so it rides every page. Shares the ["usage"] query with the Overview
 * and Billing pages, so it costs no extra fetch there. Renders nothing while
 * loading, on error, or when the balance is healthy — it must never flash a
 * false alarm before data arrives.
 */
export function LowCreditBanner() {
  const { data, isSuccess } = useQuery({
    queryKey: ["usage"],
    queryFn: getUsage,
    staleTime: 30_000,
    // A tenant that never provisioned (403 no_tenant) has no billing surface;
    // don't retry that into a banner.
    retry: (count, error) =>
      !(error instanceof ApiError && error.status < 500) && count < 2,
  });

  if (!isSuccess) return null;

  const level = creditBalanceLevel({
    balance: data.balance,
    creditsPurchased: data.creditsPurchased,
  });
  if (level === "ok") return null;

  const empty = level === "empty";

  return (
    <div
      role="alert"
      className={cn(
        "mb-5 flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 text-sm",
        empty
          ? "border-destructive/30 bg-destructive/10 text-destructive"
          : "border-warning/40 bg-warning/15 text-warning-foreground",
      )}
    >
      {empty ? (
        <Zap className="size-4 shrink-0" aria-hidden />
      ) : (
        <AlertTriangle className="size-4 shrink-0" aria-hidden />
      )}
      <p className="min-w-0 flex-1">
        {empty ? (
          <>
            <span className="font-semibold">You're out of credits.</span> Your
            agent is serving the offline fallback and capturing contacts instead
            of answering. Top up to bring it back online.
          </>
        ) : (
          <>
            <span className="font-semibold">
              Low credits — {formatCredits(data.balance)} left.
            </span>{" "}
            Add credits before you run out so your agent keeps answering.
          </>
        )}
      </p>
      <Link href="/billing" className="shrink-0">
        <Button size="sm" variant={empty ? "destructive" : "default"}>
          {empty ? "Buy credits" : "Top up"}
          <ArrowRight aria-hidden />
        </Button>
      </Link>
    </div>
  );
}
