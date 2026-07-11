"use client";

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Info } from "lucide-react";

import { CreditBalanceCard } from "@/components/billing/credit-balance-card";
import { CreditPacks } from "@/components/billing/credit-packs";
import { LedgerTable } from "@/components/billing/ledger-table";
import { PlanSection } from "@/components/billing/plan-section";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { formatCredits, getUsage, listLedger } from "@/lib/billing";

const LEDGER_PAGE_SIZE = 15;

export function BillingClient() {
  const usageQuery = useQuery({
    queryKey: ["usage"],
    queryFn: getUsage,
    staleTime: 30_000,
  });

  const [page, setPage] = React.useState(1);
  const ledgerQuery = useQuery({
    queryKey: ["ledger", { page, pageSize: LEDGER_PAGE_SIZE }],
    queryFn: () => listLedger({ page, pageSize: LEDGER_PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });

  const total = ledgerQuery.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / LEDGER_PAGE_SIZE));
  const rangeStart = total === 0 ? 0 : (page - 1) * LEDGER_PAGE_SIZE + 1;
  const rangeEnd = Math.min(page * LEDGER_PAGE_SIZE, total);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Billing</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your plan sets what's included and your monthly credit allowance; top-up
          packs add credits any time. One credit is one AI reply, and credits
          don't expire.
        </p>
      </div>

      <PlanSection />

      <CreditBalanceCard
        balance={usageQuery.data?.balance}
        creditsPurchased={usageQuery.data?.creditsPurchased}
        isLoading={usageQuery.isPending}
        hint={
          usageQuery.data
            ? `${formatCredits(usageQuery.data.creditsUsed)} used · ${formatCredits(
                usageQuery.data.creditsPurchased,
              )} purchased all-time`
            : undefined
        }
      />

      <section className="flex flex-col gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Buy credits</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Pick a pack — you'll be taken to Stripe to pay securely. Credits land
            the moment payment clears.
          </p>
        </div>
        <CreditPacks />
      </section>

      <section className="flex flex-col gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">History</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Every top-up and every reply, with the running balance.
          </p>
        </div>

        {ledgerQuery.isError ? (
          <Card>
            <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
              <p className="text-sm text-destructive">
                {ledgerQuery.error instanceof Error
                  ? ledgerQuery.error.message
                  : "Could not load history."}
              </p>
              <Button
                variant="outline"
                onClick={() => void ledgerQuery.refetch()}
              >
                Try again
              </Button>
            </CardContent>
          </Card>
        ) : (
          <>
            <LedgerTable
              data={ledgerQuery.data?.items ?? []}
              isLoading={ledgerQuery.isPending}
              isFetching={ledgerQuery.isFetching}
            />
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
              <p aria-live="polite">
                {total === 0
                  ? "No entries"
                  : `Showing ${rangeStart}–${rangeEnd} of ${total}`}
              </p>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page <= 1 || ledgerQuery.isFetching}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </Button>
                <span className="tabular-nums">
                  {page} / {pageCount}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page >= pageCount || ledgerQuery.isFetching}
                  onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                >
                  Next
                </Button>
              </div>
            </div>
          </>
        )}
      </section>

      <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
        <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p>
          Recurring plan billing, tax handling and downloadable invoices arrive
          once our payment provider is live; until then we set your plan for you.
          For a receipt or a plan change in the meantime, email{" "}
          <a
            href="mailto:billing@chaty.ge"
            className="font-medium text-foreground underline underline-offset-4"
          >
            billing@chaty.ge
          </a>
          .
        </p>
      </div>
    </div>
  );
}
