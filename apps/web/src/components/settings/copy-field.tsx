"use client";

import * as React from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface CopyFieldProps {
  /** The value shown and copied. */
  value: string;
  /** Accessible label for the copy button (e.g. "Copy public key"). */
  copyLabel: string;
  /** Render as a code block (monospace, wrap) rather than an inline field. */
  block?: boolean;
  className?: string;
}

/**
 * A read-only value with a copy button — the shared "copy your key / snippet"
 * affordance across the Settings + Agent-settings surfaces (mirrors the
 * onboarding step-embed copy pattern).
 */
export function CopyField({ value, copyLabel, block = false, className }: CopyFieldProps) {
  const [copied, setCopied] = React.useState(false);

  async function copy() {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success("Copied to clipboard");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Couldn't copy — select the text and copy it manually.");
    }
  }

  if (block) {
    return (
      <div className={cn("flex flex-col gap-2", className)}>
        <div className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-3">
          <code className="text-xs break-all text-foreground">{value}</code>
        </div>
        <Button variant="outline" size="sm" onClick={copy} className="self-start">
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? "Copied" : copyLabel}
        </Button>
      </div>
    );
  }

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <code className="flex h-9 min-w-0 flex-1 items-center overflow-x-auto rounded-md border border-input bg-muted/40 px-3 font-mono text-xs whitespace-nowrap text-foreground">
        {value}
      </code>
      <Button
        variant="outline"
        size="icon"
        onClick={copy}
        aria-label={copyLabel}
        title={copyLabel}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </Button>
    </div>
  );
}
