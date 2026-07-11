"use client";

import * as React from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, Info, Loader2, Minus } from "lucide-react";
import { toast } from "sonner";

import { PlanBanner } from "@/components/billing/plan-banner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCredits, getUsage } from "@/lib/billing";
import {
  featureLabel,
  formatPlanPrice,
  getPlanStatus,
  isAtOrOverLimit,
  isUpgrade,
  LIMIT_LABELS,
  meterLevel,
  meterPercent,
  requestPlanChange,
  subscriptionStatusMeta,
  type CurrentPlanStatus,
  type PlanId,
  type PlanUsage,
  type SerializablePlan,
} from "@/lib/plan";
import { cn } from "@/lib/utils";

/**
 * Plan management (SPEC §11.5 / §15.2): the current-plan card, usage-vs-limit
 * meters (anything at/over its cap is flagged with an upgrade CTA), and the
 * trial/starter/pro comparison. Since there is NO payment gateway yet, the
 * Upgrade CTA either redirects to a hosted checkout (once one is wired) or
 * surfaces a calm "contact us" gateway_pending state — it never self-serves a
 * paid change. Credit packs + ledger live alongside this in BillingClient.
 */
export function PlanSection() {
  const planQuery = useQuery({
    queryKey: ["plan"],
    queryFn: getPlanStatus,
    staleTime: 30_000,
  });
  // Shared with the rest of the Billing page + the layout banner — no extra fetch.
  const usageQuery = useQuery({
    queryKey: ["usage"],
    queryFn: getUsage,
    staleTime: 30_000,
  });

  const [gatewayNotice, setGatewayNotice] = React.useState<string | null>(null);

  const change = useMutation({
    mutationFn: requestPlanChange,
    onSuccess: (outcome) => {
      if (outcome.status === "redirect") {
        window.location.assign(outcome.url);
      } else {
        setGatewayNotice(outcome.message);
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not start the plan change.",
      );
    },
  });

  const onUpgrade = (plan: PlanId) => {
    setGatewayNotice(null);
    change.mutate(plan);
  };
  const pendingPlan = change.isPending
    ? (change.variables as PlanId | undefined)
    : undefined;

  if (planQuery.isError) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
          <p className="text-sm text-destructive">
            {planQuery.error instanceof Error
              ? planQuery.error.message
              : "Could not load your plan."}
          </p>
          <Button variant="outline" onClick={() => void planQuery.refetch()}>
            Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (planQuery.isPending) return <PlanSkeleton />;

  const { current, plans } = planQuery.data;
  const balance = usageQuery.data?.balance;

  return (
    <section className="flex flex-col gap-6">
      <PlanBanner status={current} balance={balance} onUpgrade={onUpgrade} />

      <CurrentPlanCard current={current} />

      <div className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Your usage</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            What you're using against your plan's limits. Anything at its cap is
            flagged — upgrade for more headroom.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {current.usage.map((u) => (
            <UsageMeter key={u.key} usage={u} onUpgrade={() => onUpgrade(nextPlan(current.plan, plans))} />
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Plans</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Every plan includes a monthly credit allowance. Prices are indicative
            while we finalize billing — you won't be charged until you confirm.
          </p>
        </div>

        {gatewayNotice && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/50 px-4 py-3 text-sm"
          >
            <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 text-muted-foreground">{gatewayNotice}</span>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-3">
          {plans.map((plan) => (
            <PlanCompareCard
              key={plan.id}
              plan={plan}
              currentPlan={current.plan}
              pending={pendingPlan === plan.id}
              disabled={change.isPending}
              onChoose={() => onUpgrade(plan.id)}
            />
          ))}
        </div>
      </div>
    </section>
  );
}

/** The next plan up the ladder from `current`, falling back to the top plan. */
function nextPlan(current: string, plans: SerializablePlan[]): PlanId {
  const idx = plans.findIndex((p) => p.id === current);
  const next = plans[idx + 1] ?? plans[plans.length - 1];
  return next!.id;
}

function CurrentPlanCard({ current }: { current: CurrentPlanStatus }) {
  const status = subscriptionStatusMeta(current.subscriptionStatus);
  const periodEnd = current.planPeriodEnd
    ? new Date(current.planPeriodEnd).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    : null;

  return (
    <Card>
      <CardContent className="flex flex-col gap-5 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted-foreground">Current plan</p>
            <div className="mt-1 flex items-center gap-2">
              <h2 className="text-2xl font-semibold tracking-tight">{current.planLabel}</h2>
              <Badge variant={status.tone}>{status.label}</Badge>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {current.priceCents > 0
                ? `${formatPlanPrice(current)} / month`
                : "No monthly charge"}
              {periodEnd
                ? ` · ${current.plan === "trial" ? "trial ends" : "renews"} ${periodEnd}`
                : ""}
            </p>
          </div>
          <div className="text-right">
            <p className="text-sm text-muted-foreground">Monthly credit allowance</p>
            <p className="mt-1 text-2xl font-semibold tabular-nums">
              {formatCredits(current.monthlyAllowance)}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function UsageMeter({ usage, onUpgrade }: { usage: PlanUsage; onUpgrade: () => void }) {
  const level = meterLevel(usage.current, usage.limit);
  const pct = meterPercent(usage.current, usage.limit);
  const flagged = isAtOrOverLimit(usage.current, usage.limit);

  const barTone =
    level === "over" || level === "at"
      ? "bg-destructive"
      : level === "warn"
        ? "bg-warning"
        : "bg-primary";

  return (
    <div className="rounded-lg border border-border p-4">
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="font-medium">{LIMIT_LABELS[usage.key]}</span>
        <span
          className={cn(
            "tabular-nums",
            flagged ? "font-semibold text-destructive" : "text-muted-foreground",
          )}
        >
          {formatCredits(usage.current)} / {formatCredits(usage.limit)}
        </span>
      </div>
      <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", barTone)}
          style={{ width: `${pct}%` }}
          role="progressbar"
          aria-valuenow={usage.current}
          aria-valuemin={0}
          aria-valuemax={usage.limit}
          aria-label={LIMIT_LABELS[usage.key]}
        />
      </div>
      {flagged && (
        <button
          type="button"
          onClick={onUpgrade}
          className="mt-2 text-xs font-medium text-destructive underline underline-offset-4 hover:opacity-80"
        >
          {usage.limit <= 0
            ? "Not on your plan — upgrade to unlock"
            : "Limit reached — upgrade for more"}
        </button>
      )}
    </div>
  );
}

interface PlanCompareCardProps {
  plan: SerializablePlan;
  currentPlan: PlanId;
  pending: boolean;
  disabled: boolean;
  onChoose: () => void;
}

function PlanCompareCard({
  plan,
  currentPlan,
  pending,
  disabled,
  onChoose,
}: PlanCompareCardProps) {
  const isCurrent = plan.id === currentPlan;
  const upgrade = isUpgrade(currentPlan, plan.id);

  return (
    <Card
      className={cn(
        "relative flex flex-col p-6",
        isCurrent && "border-primary ring-1 ring-primary/30",
      )}
    >
      {isCurrent && (
        <span className="absolute -top-2.5 left-6 rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground">
          Current plan
        </span>
      )}
      <p className="text-sm font-medium text-muted-foreground">{plan.label}</p>
      <div className="mt-1 flex items-baseline gap-1">
        <span className="text-3xl font-semibold tracking-tight tabular-nums">
          {formatPlanPrice(plan)}
        </span>
        {plan.priceCents > 0 && (
          <span className="text-sm text-muted-foreground">/mo</span>
        )}
      </div>
      <p className="mt-2 text-sm text-muted-foreground">
        <span className="font-medium text-foreground tabular-nums">
          {formatCredits(plan.monthlyCreditAllowance)}
        </span>{" "}
        credits / month
      </p>

      <ul className="mt-4 flex flex-1 flex-col gap-2 text-sm">
        <LimitRow label="Channels" value={plan.limits.maxChannels} />
        <LimitRow label="Store connections" value={plan.limits.maxCatalogConnections} />
        <LimitRow label="Products" value={plan.limits.maxProducts} />
        <LimitRow label="Team seats" value={plan.limits.maxTeamSeats} />
        <FeatureRow label="Channels" values={plan.channels} />
        {plan.integrations.length > 0 && (
          <FeatureRow label="Store sync" values={plan.integrations} />
        )}
        {plan.features.map((f) => (
          <li key={f} className="flex items-center gap-2">
            <Check className="size-4 shrink-0 text-success" aria-hidden />
            <span>{featureLabel(f)}</span>
          </li>
        ))}
      </ul>

      <Button
        className="mt-6 w-full"
        variant={isCurrent ? "outline" : upgrade ? "default" : "outline"}
        disabled={isCurrent || disabled}
        onClick={onChoose}
      >
        {pending && <Loader2 className="animate-spin" aria-hidden />}
        {isCurrent
          ? "Your plan"
          : pending
            ? "Starting…"
            : upgrade
              ? "Upgrade"
              : `Switch to ${plan.label}`}
      </Button>
    </Card>
  );
}

function LimitRow({ label, value }: { label: string; value: number }) {
  return (
    <li className="flex items-center gap-2">
      {value > 0 ? (
        <Check className="size-4 shrink-0 text-success" aria-hidden />
      ) : (
        <Minus className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className={cn(value <= 0 && "text-muted-foreground")}>
        {value > 0 ? `${formatCredits(value)} ${label.toLowerCase()}` : `No ${label.toLowerCase()}`}
      </span>
    </li>
  );
}

function FeatureRow({ label, values }: { label: string; values: string[] }) {
  return (
    <li className="flex items-start gap-2">
      <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
      <span>
        <span className="text-muted-foreground">{label}: </span>
        {values.map((v) => featureLabel(v)).join(", ")}
      </span>
    </li>
  );
}

function PlanSkeleton() {
  return (
    <section className="flex flex-col gap-6">
      <Card>
        <CardContent className="p-6">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="mt-2 h-8 w-40" />
          <Skeleton className="mt-2 h-4 w-56" />
        </CardContent>
      </Card>
      <div className="grid gap-4 sm:grid-cols-2">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="rounded-lg border border-border p-4">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="mt-3 h-2 w-full" />
          </div>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        {Array.from({ length: 3 }, (_, i) => (
          <Card key={i} className="p-6">
            <Skeleton className="h-5 w-20" />
            <Skeleton className="mt-3 h-9 w-28" />
            <Skeleton className="mt-6 h-9 w-full" />
          </Card>
        ))}
      </div>
    </section>
  );
}
