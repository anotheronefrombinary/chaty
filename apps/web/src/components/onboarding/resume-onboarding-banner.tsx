"use client";

import * as React from "react";
import Link from "next/link";
import type { Route } from "next";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Rocket, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { getTenant } from "@/lib/tenant";
import { ONBOARDING_STEPS, readOnboardingState } from "./api";

/**
 * A persistent-but-dismissable "finish setting up your agent" banner on the
 * Overview (SPEC §15.2). Shows while the wizard is incomplete so the owner can
 * resume it any time — the counterpart to the first-login gate. Dismiss is
 * per-session (sessionStorage); completing onboarding removes it for good.
 */
const DISMISS_FLAG = "chaty:onboarding-banner-dismissed";

export function ResumeOnboardingBanner() {
  const [dismissed, setDismissed] = React.useState(true);

  React.useEffect(() => {
    try {
      setDismissed(window.sessionStorage.getItem(DISMISS_FLAG) === "1");
    } catch {
      setDismissed(false);
    }
  }, []);

  const tenantQuery = useQuery({
    queryKey: ["tenant"],
    queryFn: getTenant,
    staleTime: 60_000,
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status < 500) && failureCount < 2,
  });

  const state = tenantQuery.data
    ? readOnboardingState(tenantQuery.data.tenant)
    : null;

  if (!state || state.onboarded || dismissed) return null;

  const stepLabel = `Step ${Math.min(state.step + 1, ONBOARDING_STEPS)} of ${ONBOARDING_STEPS}`;

  function dismiss() {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(DISMISS_FLAG, "1");
    } catch {
      // ignore
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
      <Rocket className="size-4 shrink-0 text-primary" aria-hidden />
      <p className="min-w-0 flex-1">
        <span className="font-semibold">Finish setting up your agent.</span>{" "}
        <span className="text-muted-foreground">
          You&apos;re on {stepLabel} — it takes about 15 minutes end to end.
        </span>
      </p>
      <Link href={"/onboarding" as Route} className="shrink-0">
        <Button size="sm">
          Resume setup
          <ArrowRight aria-hidden />
        </Button>
      </Link>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss"
        className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
