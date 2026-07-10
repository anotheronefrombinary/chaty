"use client";

import * as React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileSearch,
  Hammer,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { PlaygroundDebug } from "@/components/playground/api";

function Section({
  icon: Icon,
  title,
  count,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  count?: number;
  children: React.ReactNode;
}) {
  return (
    <section className="border-b border-border px-4 py-3.5 last:border-b-0">
      <div className="mb-2 flex items-center gap-2">
        <Icon className="size-3.5 text-muted-foreground" aria-hidden />
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {title}
        </h3>
        {count !== undefined ? (
          <span className="text-xs text-muted-foreground">({count})</span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function JsonBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <details className="group rounded-md border border-border bg-muted/40">
      <summary className="cursor-pointer list-none px-2.5 py-1.5 text-xs font-medium text-foreground select-none">
        <span className="text-muted-foreground group-open:hidden">▸ </span>
        <span className="hidden text-muted-foreground group-open:inline">▾ </span>
        {label}
      </summary>
      <div className="overflow-x-auto border-t border-border px-2.5 py-2">
        <pre className="text-[11px] leading-relaxed text-foreground">
          {JSON.stringify(value, null, 2)}
        </pre>
      </div>
    </details>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-card px-2.5 py-2">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-semibold tabular-nums">{value}</p>
    </div>
  );
}

export function WhyPanel({
  debug,
  handoff,
  costUsd,
}: {
  debug: PlaygroundDebug | null;
  handoff?: boolean;
  costUsd?: string | null;
}) {
  if (!debug) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
        <Sparkles className="size-8 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">Why this answer</p>
        <p className="max-w-xs text-sm text-muted-foreground">
          Send a message and this panel shows exactly how the agent got there — the
          rewritten query, retrieved knowledge with scores, every tool call, and the
          token cost.
        </p>
      </div>
    );
  }

  const usage = debug.usage;
  const guard = debug.guard;
  const chunks = debug.retrievedChunks;

  return (
    <div className="flex flex-col">
      {/* Query understanding */}
      <Section icon={Sparkles} title="Query understanding">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={debug.smalltalk ? "secondary" : "default"}>
            {debug.smalltalk ? "Small talk" : "Factual — retrieval forced"}
          </Badge>
          <Badge variant="outline">
            {debug.model.provider} · {debug.model.modelId}
          </Badge>
        </div>
        <p className="mt-2 text-[11px] text-muted-foreground">Rewritten search query</p>
        <p className="mt-0.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-sm">
          {debug.rewrittenQuery || <span className="text-muted-foreground">—</span>}
        </p>
      </Section>

      {/* Groundedness guards */}
      <Section icon={ShieldCheck} title="Groundedness guards">
        {handoff ? (
          <div className="flex items-start gap-2 rounded-md border border-border bg-warning/10 px-2.5 py-2">
            <AlertTriangle className="mt-0.5 size-4 text-warning-foreground" aria-hidden />
            <p className="text-xs text-foreground">
              The draft failed the §16.4 output guards twice — the agent fell back to an
              honest handoff instead of risking a fabricated answer.
            </p>
          </div>
        ) : guard && guard.violated ? (
          <div className="flex items-start gap-2 rounded-md border border-border bg-warning/10 px-2.5 py-2">
            <AlertTriangle className="mt-0.5 size-4 text-warning-foreground" aria-hidden />
            <p className="text-xs text-foreground">
              A first draft was caught and{" "}
              {guard.regenerated ? "regenerated once" : "corrected"} before sending.
            </p>
          </div>
        ) : (
          <div className="flex items-center gap-2 text-sm text-foreground">
            <CheckCircle2 className="size-4 text-success" aria-hidden />
            {debug.smalltalk ? "Clean small talk — no facts to verify." : "Passed — every quoted fact traces to a tool result."}
          </div>
        )}
        {guard && guard.violations.length > 0 ? (
          <ul className="mt-2 flex flex-col gap-1">
            {guard.violations.map((v, i) => (
              <li key={i} className="text-[11px] text-muted-foreground">
                <span className="font-medium text-foreground">{v.violation}:</span> {v.detail}
              </li>
            ))}
          </ul>
        ) : null}
      </Section>

      {/* Retrieved knowledge */}
      <Section icon={FileSearch} title="Retrieved knowledge" count={chunks.length}>
        {chunks.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No knowledge chunks retrieved this turn.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {chunks.map((chunk, i) => (
              <li
                key={i}
                className="rounded-md border border-border bg-card px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium" title={chunk.title ?? undefined}>
                    {chunk.title || "Untitled source"}
                  </span>
                  <Badge variant="outline" className="tabular-nums">
                    {chunk.score.toFixed(3)}
                  </Badge>
                </div>
                <p className="mt-1 line-clamp-3 text-[11px] text-muted-foreground">
                  {chunk.content}
                </p>
                {chunk.url ? (
                  <a
                    href={chunk.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="mt-1 inline-block max-w-full truncate text-[11px] text-foreground underline-offset-4 hover:underline"
                  >
                    {chunk.url}
                  </a>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {/* Tool calls */}
      <Section icon={Hammer} title="Tool calls" count={debug.toolCalls.length}>
        {debug.toolCalls.length === 0 ? (
          <p className="text-xs text-muted-foreground">No tools were called this turn.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {debug.toolCalls.map((call, i) => {
              const result = debug.toolResults[i];
              return (
                <li key={i} className="rounded-md border border-border bg-card p-2">
                  <p className="mb-1.5 font-mono text-xs font-medium">{call.toolName}</p>
                  <div className="flex flex-col gap-1.5">
                    <JsonBlock label="arguments" value={call.input} />
                    {result ? (
                      <JsonBlock label="result" value={result.output} />
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {/* Cost */}
      <Section icon={Sparkles} title="Tokens & cost">
        <div className={cn("grid grid-cols-3 gap-2")}>
          <Stat label="Input" value={usage.inputTokens != null ? String(usage.inputTokens) : "—"} />
          <Stat label="Output" value={usage.outputTokens != null ? String(usage.outputTokens) : "—"} />
          <Stat label="Total" value={usage.totalTokens != null ? String(usage.totalTokens) : "—"} />
        </div>
        <p className="mt-2 text-[11px] text-muted-foreground">
          {costUsd != null
            ? `Estimated cost: ${costUsd} USD`
            : "Cost per reply appears once a model provider and pricing are configured (playground runs on the internal key, §5.4)."}
        </p>
      </Section>
    </div>
  );
}
