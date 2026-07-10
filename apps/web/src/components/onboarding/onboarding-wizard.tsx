"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/api";
import { getTenant } from "@/lib/tenant";
import { cn } from "@/lib/utils";
import { readOnboardingState, saveOnboarding } from "./api";
import { StepBasics } from "./step-basics";
import { StepKnowledge } from "./step-knowledge";
import { StepProducts } from "./step-products";
import { StepPlayground } from "./step-playground";
import { StepEmbed } from "./step-embed";
import type { StepProps } from "./step-shared";

const STEP_LABELS = [
  "Business",
  "Knowledge",
  "Products",
  "Test",
  "Embed",
] as const;

export function OnboardingWizard() {
  const router = useRouter();
  const queryClient = useQueryClient();

  const tenantQuery = useQuery({
    queryKey: ["tenant"],
    queryFn: getTenant,
    staleTime: 60_000,
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status < 500) && failureCount < 2,
  });

  const [step, setStep] = React.useState<number | null>(null);
  const [furthest, setFurthest] = React.useState(0);
  const [finishing, setFinishing] = React.useState(false);

  // Resume: seed the step from persisted progress once the tenant loads.
  React.useEffect(() => {
    if (step !== null || !tenantQuery.data) return;
    const { step: saved } = readOnboardingState(tenantQuery.data.tenant);
    setStep(saved);
    setFurthest(saved);
  }, [step, tenantQuery.data]);

  function persist(target: number, completed = false) {
    // Best-effort: progress persistence never blocks the wizard.
    void saveOnboarding({
      step: target,
      ...(completed ? { completed: true } : {}),
    }).catch(() => {});
  }

  function goTo(target: number) {
    const clamped = Math.max(0, Math.min(STEP_LABELS.length - 1, target));
    setStep(clamped);
    if (clamped > furthest) {
      setFurthest(clamped);
      persist(clamped);
    }
  }

  function goNext() {
    if (step === null) return;
    goTo(step + 1);
  }
  function goBack() {
    if (step === null) return;
    goTo(step - 1);
  }

  async function finish() {
    setFinishing(true);
    try {
      await saveOnboarding({ step: STEP_LABELS.length - 1, completed: true });
      await queryClient.invalidateQueries({ queryKey: ["tenant"] });
      toast.success("Your agent is live — you're all set!");
      router.push("/overview");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Couldn't finish setup",
      );
      setFinishing(false);
    }
  }

  if (tenantQuery.isPending || step === null) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-80 w-full" />
      </div>
    );
  }

  if (tenantQuery.isError || !tenantQuery.data) {
    return (
      <div className="mx-auto mt-10 flex max-w-md flex-col items-center gap-3 text-center">
        <p className="text-sm text-muted-foreground">
          Couldn&apos;t load your workspace.
        </p>
        <Button variant="outline" size="sm" onClick={() => void tenantQuery.refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const tenant = tenantQuery.data.tenant;

  const stepProps: StepProps = {
    tenant,
    onContinue: goNext,
    onBack: step > 0 ? goBack : undefined,
    onFinish: finish,
    finishing,
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">
          Get your agent live
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Five quick steps — about fifteen minutes to a working, grounded agent.
        </p>
      </div>

      <Stepper current={step} furthest={furthest} onJump={goTo} />

      <div>
        {step === 0 ? (
          <StepBasics {...stepProps} />
        ) : step === 1 ? (
          <StepKnowledge {...stepProps} />
        ) : step === 2 ? (
          <StepProducts {...stepProps} />
        ) : step === 3 ? (
          <StepPlayground {...stepProps} />
        ) : (
          <StepEmbed {...stepProps} />
        )}
      </div>
    </div>
  );
}

function Stepper({
  current,
  furthest,
  onJump,
}: {
  current: number;
  furthest: number;
  onJump: (step: number) => void;
}) {
  return (
    <ol className="flex items-center gap-1 sm:gap-2">
      {STEP_LABELS.map((label, i) => {
        const done = i < current;
        const active = i === current;
        const reachable = i <= furthest;
        return (
          <li key={label} className="flex flex-1 items-center gap-1 sm:gap-2">
            <button
              type="button"
              disabled={!reachable}
              onClick={() => reachable && onJump(i)}
              aria-current={active ? "step" : undefined}
              className={cn(
                "flex items-center gap-2 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring",
                reachable ? "cursor-pointer" : "cursor-default",
              )}
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold transition-colors",
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : done
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border text-muted-foreground",
                )}
              >
                {done ? <Check className="size-3.5" aria-hidden /> : i + 1}
              </span>
              <span
                className={cn(
                  "hidden text-sm font-medium sm:inline",
                  active
                    ? "text-foreground"
                    : reachable
                      ? "text-muted-foreground"
                      : "text-muted-foreground/60",
                )}
              >
                {label}
              </span>
            </button>
            {i < STEP_LABELS.length - 1 ? (
              <span
                className={cn(
                  "h-px flex-1",
                  i < current ? "bg-primary/40" : "bg-border",
                )}
                aria-hidden
              />
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
