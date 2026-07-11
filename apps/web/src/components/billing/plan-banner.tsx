"use client";

import { AlertTriangle, Clock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { formatCredits } from "@/lib/billing";
import {
  allowanceLevel,
  recommendedUpgrade,
  trialInfo,
  type CurrentPlanStatus,
  type PlanId,
} from "@/lib/plan";
import { cn } from "@/lib/utils";

/**
 * Plan-level banner (SPEC §11.5): a trial-ending nudge and/or a low monthly
 * allowance warning. Distinct from the persistent LowCreditBanner (§5.5, which
 * owns the hard zero-balance state) — this one fires while the trial is winding
 * down or the plan allowance is nearly spent but credits remain. Renders nothing
 * when neither applies. `onUpgrade` opens the same change flow as the CTAs.
 */
export function PlanBanner({
  status,
  balance,
  onUpgrade,
}: {
  status: CurrentPlanStatus;
  balance: number | undefined;
  onUpgrade: (plan: PlanId) => void;
}) {
  const trial = trialInfo(status);
  const lowAllowance =
    balance !== undefined &&
    allowanceLevel(balance, status.monthlyAllowance) === "low";

  if (!trial.endingSoon && !lowAllowance) return null;

  const upgradeTo = recommendedUpgrade(status.plan);

  if (trial.endingSoon) {
    const ended = trial.daysLeft !== null && trial.daysLeft <= 0;
    return (
      <BannerShell tone="warning" icon={<Clock className="size-4 shrink-0" aria-hidden />}>
        <p className="min-w-0 flex-1">
          <span className="font-semibold">
            {ended
              ? "Your trial has ended."
              : `Your trial ends in ${trial.daysLeft} day${trial.daysLeft === 1 ? "" : "s"}.`}
          </span>{" "}
          Choose a plan to keep your agent answering and your monthly credits flowing.
        </p>
        {upgradeTo && (
          <Button size="sm" className="shrink-0" onClick={() => onUpgrade(upgradeTo)}>
            Choose a plan
          </Button>
        )}
      </BannerShell>
    );
  }

  return (
    <BannerShell
      tone="warning"
      icon={<AlertTriangle className="size-4 shrink-0" aria-hidden />}
    >
      <p className="min-w-0 flex-1">
        <span className="font-semibold">
          Low on this month's credits — {formatCredits(balance ?? 0)} left.
        </span>{" "}
        Your {status.planLabel} plan includes {formatCredits(status.monthlyAllowance)} credits a
        month. Top up or move up a plan before you run out.
      </p>
      {upgradeTo && (
        <Button size="sm" className="shrink-0" onClick={() => onUpgrade(upgradeTo)}>
          Upgrade
        </Button>
      )}
    </BannerShell>
  );
}

function BannerShell({
  tone,
  icon,
  children,
}: {
  tone: "warning";
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 text-sm",
        tone === "warning" && "border-warning/40 bg-warning/15 text-warning-foreground",
      )}
    >
      {icon}
      {children}
    </div>
  );
}
