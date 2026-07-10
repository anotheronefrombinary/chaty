"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  Headset,
  MessageCircleQuestion,
  TriangleAlert,
} from "lucide-react";

import { CreditBalanceCard } from "@/components/billing/credit-balance-card";
import { RepliesChart } from "@/components/billing/replies-chart";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/api";
import { formatCredits, getUsage, listRecentHandoffs } from "@/lib/billing";
import { listDocuments } from "@/lib/documents";
import { formatRelativeTime } from "@/lib/format";

export function OverviewClient() {
  const usageQuery = useQuery({
    queryKey: ["usage"],
    queryFn: getUsage,
    staleTime: 30_000,
  });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your agent's health at a glance.
        </p>
      </div>

      <FailedSyncsAlert />

      <CreditBalanceCard
        balance={usageQuery.data?.balance}
        creditsPurchased={usageQuery.data?.creditsPurchased}
        isLoading={usageQuery.isPending}
        hint={
          usageQuery.data
            ? `${formatCredits(usageQuery.data.creditsUsed)} replies billed all-time`
            : undefined
        }
        action={
          <Link href="/billing">
            <Button>
              Buy credits
              <ArrowRight aria-hidden />
            </Button>
          </Link>
        }
      />

      <RepliesChart
        data={usageQuery.data?.repliesByDay}
        isLoading={usageQuery.isPending}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <TopQuestions
          items={usageQuery.data?.topQuestions}
          isLoading={usageQuery.isPending}
        />
        <RecentHandoffs />
      </div>
    </div>
  );
}

function FailedSyncsAlert() {
  const { data } = useQuery({
    queryKey: ["documents"],
    queryFn: listDocuments,
    staleTime: 30_000,
    retry: (count, error) =>
      !(error instanceof ApiError && error.status < 500) && count < 2,
  });

  const failed = (data ?? []).filter((d) => d.status === "failed");
  if (failed.length === 0) return null;

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
    >
      <TriangleAlert className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-semibold">
          {failed.length} source{failed.length === 1 ? "" : "s"} failed to sync.
        </span>{" "}
        Your agent is answering without {failed.length === 1 ? "it" : "them"} —
        re-sync so it has the full picture.
      </p>
      <Link href="/knowledge" className="shrink-0">
        <Button size="sm" variant="outline">
          Review knowledge
          <ArrowRight aria-hidden />
        </Button>
      </Link>
    </div>
  );
}

function TopQuestions({
  items,
  isLoading,
}: {
  items: { question: string; count: number }[] | undefined;
  isLoading: boolean;
}) {
  return (
    <Card className="flex flex-col">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <MessageCircleQuestion className="size-4" aria-hidden />
          Top questions
        </CardTitle>
      </CardHeader>
      <CardContent className="flex-1">
        {isLoading ? (
          <div className="flex flex-col gap-2.5">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </div>
        ) : !items || items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No customer questions yet.
          </p>
        ) : (
          <ol className="flex flex-col gap-1">
            {items.map((q, i) => (
              <li
                key={`${i}-${q.question}`}
                className="flex items-center justify-between gap-3 rounded-md px-1.5 py-1.5 text-sm hover:bg-muted/50"
              >
                <span className="min-w-0 flex-1 truncate" title={q.question}>
                  <span className="mr-1.5 text-muted-foreground tabular-nums">
                    {i + 1}.
                  </span>
                  {q.question}
                </span>
                <Badge variant="secondary" className="tabular-nums">
                  {formatCredits(q.count)}
                </Badge>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

function RecentHandoffs() {
  const { data, isPending, isError } = useQuery({
    queryKey: ["handoffs", { limit: 5 }],
    queryFn: () => listRecentHandoffs(5),
    staleTime: 30_000,
  });

  return (
    <Card className="flex flex-col">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Headset className="size-4" aria-hidden />
          Recent handoffs
        </CardTitle>
      </CardHeader>
      <CardContent className="flex-1">
        {isPending ? (
          <div className="flex flex-col gap-2.5">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : isError ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Couldn't load handoffs.
          </p>
        ) : !data || data.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No handoffs yet — the agent is handling everything on its own.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border">
            {data.map((h) => {
              const contact = h.contactEmail || h.contactPhone;
              return (
                <li
                  key={h.id}
                  className="flex items-center justify-between gap-3 py-2 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium">
                      {contact || "Handoff requested"}
                    </p>
                    {h.reason && (
                      <p className="truncate text-xs text-muted-foreground">
                        {h.reason}
                      </p>
                    )}
                  </div>
                  <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">
                    {formatRelativeTime(h.createdAt)}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
