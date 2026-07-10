"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, BookOpen, HelpCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { listUnansweredQuestions } from "@/components/conversations/api";
import { formatRelativeTime } from "@/lib/format";

/**
 * Overview "unanswered questions" — the knowledge-gap list that drives
 * retention (SPEC §15.2, §16.6). Real customer questions the agent had to punt
 * on (not-sure / handoff), grouped and counted. Sits below the billing
 * OverviewClient (which owns top-questions / handoffs); this closes the loop by
 * pointing the owner at what to teach the agent next.
 */
export function UnansweredQuestions() {
  const query = useQuery({
    queryKey: ["conversations", "unanswered", 8],
    queryFn: () => listUnansweredQuestions(8),
    staleTime: 30_000,
  });

  const items = query.data ?? [];

  return (
    <Card className="flex flex-col">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <HelpCircle className="size-4" aria-hidden />
          Unanswered questions
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {query.isPending ? (
          <div className="flex flex-col gap-2.5">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </div>
        ) : query.isError ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Couldn&apos;t load knowledge gaps.
          </p>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No knowledge gaps yet — your agent has been able to answer
            everything so far.
          </p>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted-foreground">
              Questions your agent couldn&apos;t answer. Add these to your
              knowledge so it can next time.
            </p>
            <ol className="flex flex-1 flex-col gap-1">
              {items.map((q, i) => (
                <li
                  key={`${i}-${q.question}`}
                  className="flex items-center justify-between gap-3 rounded-md px-1.5 py-1.5 text-sm hover:bg-muted/50"
                >
                  <span className="min-w-0 flex-1">
                    <span
                      className="block truncate"
                      title={q.question}
                    >
                      {q.question}
                    </span>
                    {q.lastAt ? (
                      <span className="text-xs text-muted-foreground">
                        last asked {formatRelativeTime(q.lastAt)}
                      </span>
                    ) : null}
                  </span>
                  <Badge variant="warning" className="shrink-0 tabular-nums">
                    {q.count}×
                  </Badge>
                </li>
              ))}
            </ol>
            <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
              <Link href="/knowledge">
                <Button variant="outline" size="sm">
                  <BookOpen aria-hidden />
                  Add knowledge
                </Button>
              </Link>
              <Link href="/conversations">
                <Button variant="ghost" size="sm">
                  Review conversations
                  <ArrowRight aria-hidden />
                </Button>
              </Link>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
