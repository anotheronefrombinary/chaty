"use client";

import * as React from "react";
import Link from "next/link";
import { ExternalLink, FlaskConical } from "lucide-react";

import { Button } from "@/components/ui/button";
import { StepCard, StepFooter, type StepProps } from "./step-shared";

export function StepPlayground({ onContinue, onBack }: StepProps) {
  return (
    <StepCard
      title="Take it for a spin"
      description="The playground lets you chat with your agent exactly as a customer would — and shows you why it answered the way it did. It's free and doesn't touch your credits."
    >
      <div className="flex flex-col items-center gap-4 rounded-lg border border-dashed border-border p-8 text-center">
        <div className="flex size-12 items-center justify-center rounded-full bg-primary/10">
          <FlaskConical className="size-6 text-primary" aria-hidden />
        </div>
        <div className="max-w-md">
          <p className="text-sm font-medium">Ask your agent a real question</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Try &quot;how much is delivery?&quot; or ask about a product. If an
            answer looks off, come back and add the missing knowledge — then test
            again.
          </p>
        </div>
        <Link href="/playground" target="_blank" rel="noopener noreferrer">
          <Button>
            Open the playground
            <ExternalLink aria-hidden />
          </Button>
        </Link>
        <p className="text-xs text-muted-foreground">
          Opens in a new tab — your progress here is saved.
        </p>
      </div>

      <StepFooter
        onBack={onBack}
        onPrimary={onContinue}
        primaryLabel="I've tested it — continue"
      />
    </StepCard>
  );
}
