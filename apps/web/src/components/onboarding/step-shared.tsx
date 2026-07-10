"use client";

import * as React from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { TenantProfile } from "@chaty/core/tenants";

/** Common props every wizard step receives from the shell. */
export interface StepProps {
  tenant: TenantProfile;
  /** Advance to the next step (persists furthest-reached progress). */
  onContinue: () => void;
  /** Go back a step — omitted on the first step. */
  onBack?: () => void;
  /** Complete the wizard — meaningful on the last step only. */
  onFinish?: () => void;
  /** True while the finish request is in flight. */
  finishing?: boolean;
}

/** A step card shell — title + description + body, matching the dashboard UI. */
export function StepCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg">{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-5">{children}</CardContent>
    </Card>
  );
}

/**
 * The standardized bottom action row for every step: [Back] … [Skip] [Primary].
 * Keeps forward side-effects local to each step while placement stays uniform.
 */
export function StepFooter({
  onBack,
  onSkip,
  skipLabel = "Skip",
  primaryLabel = "Continue",
  onPrimary,
  primaryDisabled,
  primaryLoading,
}: {
  onBack?: () => void;
  onSkip?: () => void;
  skipLabel?: string;
  primaryLabel?: string;
  onPrimary: () => void;
  primaryDisabled?: boolean;
  primaryLoading?: boolean;
}) {
  return (
    <div className="mt-1 flex items-center justify-between gap-2 border-t border-border pt-4">
      <div>
        {onBack ? (
          <Button variant="ghost" onClick={onBack} disabled={primaryLoading}>
            <ArrowLeft aria-hidden />
            Back
          </Button>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {onSkip ? (
          <Button variant="ghost" onClick={onSkip} disabled={primaryLoading}>
            {skipLabel}
          </Button>
        ) : null}
        <Button
          onClick={onPrimary}
          disabled={primaryDisabled || primaryLoading}
        >
          {primaryLoading ? "Saving…" : primaryLabel}
          {!primaryLoading ? <ArrowRight aria-hidden /> : null}
        </Button>
      </div>
    </div>
  );
}
