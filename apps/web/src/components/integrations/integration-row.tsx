"use client";

/**
 * The integrations directory vocabulary (one place, so every panel matches).
 * A flat, hairline-divided list of native <details> rows with progressive
 * disclosure — no nested cards, no forms open until acted on. On-brand:
 * Emerald accent, flat (border + surface tone), mono status chips.
 */
import * as React from "react";
import { cn } from "@/lib/utils";

/** A section: a plain mono heading + one intro line + the divided row list. */
export function IntegrationSection({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col">
      <h2 className="text-muted-foreground font-mono text-xs font-semibold tracking-[0.12em] uppercase">
        {title}
      </h2>
      {intro ? <p className="text-muted-foreground mt-1 text-sm">{intro}</p> : null}
      <div className="mt-3 border-t border-border">{children}</div>
    </section>
  );
}

/** A quiet label between rows (e.g. "Meta channels — available after review"). */
export function RowGroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="text-muted-foreground border-b border-border px-1 pt-4 pb-1.5 text-xs">
      {children}
    </p>
  );
}

export type StatusTone = "live" | "wait" | "off" | "bad";

const toneClass: Record<StatusTone, string> = {
  live: "bg-success/15 text-success",
  wait: "bg-warning/20 text-warning",
  off: "border border-border text-muted-foreground",
  bad: "bg-destructive/12 text-destructive",
};

export function StatusChip({ tone, label }: { tone: StatusTone; label: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-xs font-medium whitespace-nowrap",
        toneClass[tone],
      )}
    >
      {tone !== "off" ? <span className="size-1.5 rounded-full bg-current" /> : null}
      {label}
    </span>
  );
}

/**
 * One integration row. Native <details> so disclosure is keyboard-accessible and
 * needs no JS/controlled state. Collapsed by default — expand to connect/manage.
 */
export function IntegrationRow({
  monogram,
  name,
  meta,
  status,
  quiet = false,
  children,
}: {
  monogram: string;
  name: string;
  meta: string;
  status: { tone: StatusTone; label: string };
  quiet?: boolean;
  children: React.ReactNode;
}) {
  return (
    <details className="group border-b border-border">
      <summary className="focus-visible:ring-ring grid cursor-pointer list-none grid-cols-[36px_1fr_auto] items-center gap-3.5 rounded-md px-1 py-3.5 outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
        <span
          className={cn(
            "bg-secondary grid size-9 place-items-center rounded-md text-sm font-bold",
            quiet && "opacity-70",
          )}
          aria-hidden="true"
        >
          {monogram}
        </span>
        <span className="min-w-0">
          <span className={cn("block truncate text-sm font-medium", quiet && "opacity-70")}>
            {name}
          </span>
          <span className="text-muted-foreground block truncate text-[0.82rem]">{meta}</span>
        </span>
        <span className="flex items-center gap-3">
          <StatusChip tone={status.tone} label={status.label} />
          <svg
            className="text-muted-foreground transition-transform group-open:rotate-90"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            aria-hidden="true"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
        </span>
      </summary>
      <div className="flex flex-col gap-3.5 px-1 pt-1 pb-5 pl-4 sm:pl-12">{children}</div>
    </details>
  );
}
