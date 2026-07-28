import { ChevronDown } from "lucide-react";
import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * A disclosure — native `<details>`/`<summary>`, nothing else.
 *
 * The browser already ships this widget correctly: keyboard operable, announced
 * as expanded/collapsed by screen readers, findable by in-page search (browsers
 * open a closed `<details>` to reveal a match), and fully working with
 * JavaScript disabled. A hand-rolled button + state + ARIA would be more code
 * and strictly worse — and this project has no Radix.
 *
 * DESIGN.md: hairline separation, no shadow, one 120–180ms transition on the
 * chevron, and the focus ring (the one sanctioned `box-shadow`) on the summary.
 */
export interface DisclosureProps extends Omit<React.ComponentProps<"details">, "title"> {
  /** The always-visible question/label. */
  summary: React.ReactNode;
  /** Optional trailing element in the summary row (a badge, a count). */
  meta?: React.ReactNode;
  summaryClassName?: string;
  contentClassName?: string;
}

export function Disclosure({
  summary,
  meta,
  className,
  summaryClassName,
  contentClassName,
  children,
  ...props
}: DisclosureProps) {
  return (
    <details className={cn("group border-b border-border", className)} {...props}>
      <summary
        className={cn(
          "flex cursor-pointer list-none items-baseline gap-4 rounded-sm py-4 font-medium outline-none select-none",
          "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          "[&::-webkit-details-marker]:hidden",
          summaryClassName,
        )}
      >
        <span className="flex-1 text-pretty">{summary}</span>
        {meta ? <span className="shrink-0">{meta}</span> : null}
        <ChevronDown
          aria-hidden
          className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform duration-150 ease-[cubic-bezier(0.2,0.6,0.2,1)] group-open:rotate-180 group-open:text-brand"
        />
      </summary>
      <div className={cn("pb-5 text-muted-foreground text-pretty", contentClassName)}>
        {children}
      </div>
    </details>
  );
}
