"use client";

import * as React from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { formatCredits, type DayReplies } from "@/lib/billing";
import { cn } from "@/lib/utils";

type Range = 7 | 30;

function labelForDay(day: string): string {
  // day is a UTC YYYY-MM-DD; render it stably in UTC so the label matches the bucket.
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

interface RepliesChartProps {
  /** Exactly 30 entries oldest→newest, as returned by GET /api/admin/usage. */
  data: DayReplies[] | undefined;
  isLoading: boolean;
}

/**
 * Replies-per-day (SPEC §15.2 Overview). One series, so no legend — the title
 * names it (dataviz: a single series needs no legend box). Bars use the one
 * brand accent, a recessive baseline, and each carries a hover title +
 * aria-label so identity is never colour-alone.
 */
export function RepliesChart({ data, isLoading }: RepliesChartProps) {
  const [range, setRange] = React.useState<Range>(7);

  const series = React.useMemo(() => {
    if (!data) return [];
    return data.slice(-range);
  }, [data, range]);

  const total = series.reduce((sum, d) => sum + d.replies, 0);
  const max = Math.max(1, ...series.map((d) => d.replies));

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium">Replies</h2>
          {isLoading ? (
            <Skeleton className="mt-1 h-7 w-24" />
          ) : (
            <p className="mt-0.5 text-2xl font-semibold tracking-tight tabular-nums">
              {formatCredits(total)}
              <span className="ml-1.5 text-sm font-normal text-muted-foreground">
                in {range} days
              </span>
            </p>
          )}
        </div>
        <div
          role="group"
          aria-label="Chart range"
          className="flex rounded-md border border-border p-0.5 text-xs font-medium"
        >
          {([7, 30] as const).map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={range === r}
              onClick={() => setRange(r)}
              className={cn(
                "rounded px-2.5 py-1 transition-colors",
                range === r
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {r}d
            </button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <Skeleton className="h-32 w-full" />
      ) : total === 0 ? (
        <div className="flex h-32 items-center justify-center rounded-md bg-muted/30 text-sm text-muted-foreground">
          No replies in the last {range} days yet.
        </div>
      ) : (
        <div>
          <div className="flex h-32 items-end gap-[2px]" aria-hidden="false">
            {series.map((d) => {
              const pct = d.replies === 0 ? 0 : Math.max(6, (d.replies / max) * 100);
              return (
                <div
                  key={d.day}
                  className="group relative flex flex-1 items-end"
                  style={{ height: "100%" }}
                >
                  {d.replies === 0 ? (
                    <div
                      className="h-0.5 w-full rounded-full bg-border"
                      role="img"
                      aria-label={`${labelForDay(d.day)}: 0 replies`}
                      title={`${labelForDay(d.day)}: 0 replies`}
                    />
                  ) : (
                    <div
                      className="w-full rounded-t-sm bg-primary/80 transition-colors group-hover:bg-primary"
                      style={{ height: `${pct}%` }}
                      role="img"
                      aria-label={`${labelForDay(d.day)}: ${d.replies} repl${d.replies === 1 ? "y" : "ies"}`}
                      title={`${labelForDay(d.day)}: ${formatCredits(d.replies)} repl${d.replies === 1 ? "y" : "ies"}`}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div className="mt-2 flex justify-between text-xs text-muted-foreground">
            <span>{labelForDay(series[0]?.day ?? "")}</span>
            <span>{labelForDay(series[series.length - 1]?.day ?? "")}</span>
          </div>
        </div>
      )}
    </div>
  );
}
