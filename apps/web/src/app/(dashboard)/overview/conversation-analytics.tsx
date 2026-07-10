"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Frown, Sparkles, TrendingUp } from "lucide-react";

import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * Overview "conversation analysis" card — the SPEC §11.4 rollup surfaced for
 * the owner: leads captured, unhappy conversations, and the intent mix from the
 * idle-analysis job. Sits alongside the billing OverviewClient and the
 * knowledge-gap list; it reads its own endpoint so it never collides with those
 * cards. Types are declared locally so this client module never chains into the
 * pg-backed server modules.
 */

interface IntentCount {
  intent: string;
  count: number;
}
interface ProductMentionCount {
  name: string;
  count: number;
}
interface AnalysisAnalyticsResponse {
  windowDays: number;
  analyzedConversations: number;
  leadsCaptured: number;
  unhappyConversations: number;
  sentiment: { positive: number; neutral: number; negative: number };
  intents: IntentCount[];
  topProducts: ProductMentionCount[];
}

/** Human labels for the closed intent vocabulary (must mirror @chaty/core ANALYSIS_INTENTS). */
const INTENT_LABEL: Record<string, string> = {
  product_inquiry: "Product inquiry",
  pricing: "Pricing",
  order_placement: "Order placement",
  order_status: "Order status",
  delivery: "Delivery",
  returns_refund: "Return / refund",
  support: "Support",
  complaint: "Complaint",
  greeting: "Greeting",
  other: "Other",
};

function StatTile({
  icon,
  label,
  value,
  accent,
}: {
  icon: ReactNode;
  label: string;
  value: number;
  accent?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border p-3">
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        {label}
      </span>
      <span
        className={`text-2xl font-semibold tabular-nums ${accent ? "text-warning" : ""}`}
      >
        {value}
      </span>
    </div>
  );
}

export function ConversationAnalytics() {
  const query = useQuery({
    queryKey: ["analytics", "conversation", 30],
    queryFn: () => apiFetch<AnalysisAnalyticsResponse>("/api/admin/analytics"),
    staleTime: 60_000,
  });

  const data = query.data;

  return (
    <Card className="flex flex-col">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="size-4" aria-hidden />
          Conversation insights
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {query.isPending ? (
          <div className="grid grid-cols-2 gap-3">
            {Array.from({ length: 2 }, (_, i) => (
              <Skeleton key={i} className="h-20 w-full" />
            ))}
          </div>
        ) : query.isError ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Couldn&apos;t load conversation insights.
          </p>
        ) : !data || data.analyzedConversations === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No analyzed conversations yet. Once customers chat with your agent,
            we summarize each idle conversation automatically.
          </p>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted-foreground">
              From {data.analyzedConversations} analyzed conversation
              {data.analyzedConversations === 1 ? "" : "s"} in the last{" "}
              {data.windowDays} days.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <StatTile
                icon={<TrendingUp className="size-3.5" aria-hidden />}
                label="Leads captured"
                value={data.leadsCaptured}
              />
              <StatTile
                icon={<Frown className="size-3.5" aria-hidden />}
                label="Unhappy conversations"
                value={data.unhappyConversations}
                accent={data.unhappyConversations > 0}
              />
            </div>

            {data.intents.length > 0 ? (
              <div className="mt-4">
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  Top intents
                </p>
                <ul className="flex flex-col gap-1">
                  {data.intents.slice(0, 5).map((i) => (
                    <li
                      key={i.intent}
                      className="flex items-center justify-between gap-3 rounded-md px-1.5 py-1 text-sm hover:bg-muted/50"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {INTENT_LABEL[i.intent] ?? i.intent}
                      </span>
                      <Badge variant="secondary" className="shrink-0 tabular-nums">
                        {i.count}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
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
