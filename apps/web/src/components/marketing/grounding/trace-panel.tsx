import * as React from "react";
import { AlertTriangle, Check, ShieldCheck, X } from "lucide-react";

import { GuardConnectors } from "@/components/marketing/grounding/guard-connectors";
import { Badge } from "@/components/ui/badge";
import {
  FLYWHEEL,
  FORCED_RETRIEVAL,
  GUARD_ALSO_CHECKED,
  GUARD_DRAFT_ACCEPTED,
  GUARD_DRAFT_REJECTED,
  GUARD_OUTCOME,
  GUARD_ROWS,
  GUARD_VIOLATION_DETAILS,
  TRUTH_BOUNDARY,
  amountSegments,
  connectorLinks,
  type GroundingMechanism,
  type GuardDraft,
} from "@/lib/marketing/grounding";
import type { Dictionary } from "@/lib/marketing/i18n";
import { cn } from "@/lib/utils";

type GroundingCopy = Dictionary["home"]["grounding"];

/**
 * The Trace panel — a marketing re-cut of the real playground "Why this answer"
 * panel (`components/playground/why-panel.tsx`), and deliberately built from its
 * idioms: hairline-separated sections with micro uppercase labels, mono for
 * every number that means something, and the same `<details>/<summary>` block
 * for raw tool JSON. A merchant who signs up meets this panel again on day one,
 * with their own data in it.
 *
 * SERVER component. Only the connector overlay ships JavaScript.
 */
export function TracePanel({
  mechanism,
  dict,
}: {
  mechanism: GroundingMechanism;
  dict: GroundingCopy;
}) {
  const copy = dict.mechanisms[mechanism.kind];
  return (
    <article className="border-border bg-card overflow-hidden rounded-xl border">
      <header className="border-border border-b px-4 py-4 sm:px-5">
        <div className="flex items-baseline justify-between gap-4">
          <h3 className="text-base font-semibold tracking-[-0.01em] text-balance">
            {copy.name}
          </h3>
          <span className="tnum text-muted-foreground shrink-0 text-xs">
            {mechanism.section}
          </span>
        </div>
        <p className="text-muted-foreground mt-2 max-w-[64ch] text-sm/6 text-pretty">
          {copy.claim}
        </p>
      </header>

      {mechanism.kind === "boundary" ? <BoundaryBody dict={dict} /> : null}
      {mechanism.kind === "retrieval" ? <RetrievalBody dict={dict} /> : null}
      {mechanism.kind === "guards" ? <GuardsBody dict={dict} /> : null}
      {mechanism.kind === "flywheel" ? <FlywheelBody dict={dict} /> : null}
    </article>
  );
}

/* -------------------------------------------------------------- primitives -- */

function Section({
  title,
  children,
  className,
}: {
  title: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn("border-border border-b px-4 py-4 last:border-b-0 sm:px-5", className)}
    >
      <h4 className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">
        {title}
      </h4>
      <div className="mt-2.5">{children}</div>
    </section>
  );
}

/** The why-panel's raw-JSON disclosure, verbatim in behaviour. */
function JsonBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <details className="group border-border bg-muted/40 rounded-md border">
      {/* This sits on a forced-dark band, so the ring offsets against the
          band's own --background, not the page's. */}
      <summary className="text-foreground focus-visible:ring-ring focus-visible:ring-offset-background cursor-pointer list-none rounded-md px-2.5 py-1.5 text-xs font-medium outline-none select-none focus-visible:ring-2 focus-visible:ring-offset-2">
        <span className="text-muted-foreground group-open:hidden">▸ </span>
        <span className="text-muted-foreground hidden group-open:inline">▾ </span>
        {label}
      </summary>
      <div className="border-border overflow-x-auto border-t px-2.5 py-2">
        <pre className="text-foreground text-[11px] leading-relaxed">
          {JSON.stringify(value, null, 2)}
        </pre>
      </div>
    </details>
  );
}

/** tool name + argument summary, the way the evidence rail prints one. */
function ToolLine({ name, args }: { name: string; args: string }) {
  return (
    <p className="tnum text-foreground text-xs break-words">
      {name}
      <span className="text-muted-foreground"> {args}</span>
    </p>
  );
}

/* ------------------------------------------------------- 1 · truth boundary -- */

function BoundaryBody({ dict }: { dict: GroundingCopy }) {
  return (
    <Section title={dict.labels.contextHeading}>
      <ul className="border-border divide-border divide-y rounded-md border">
        {TRUTH_BOUNDARY.map((item) => (
          <li key={item.text} className="flex items-start gap-2.5 px-3 py-2.5">
            {item.inContext ? (
              <Check className="text-brand mt-1 size-3.5 shrink-0" aria-hidden />
            ) : (
              <X className="text-muted-foreground mt-1 size-3.5 shrink-0" aria-hidden />
            )}
            <span
              className={cn(
                "text-sm/6",
                item.inContext
                  ? "text-foreground"
                  : "text-muted-foreground decoration-muted-foreground/70 line-through",
              )}
            >
              {item.text}
            </span>
            <span className="tnum text-muted-foreground ml-auto shrink-0 self-center pl-3 text-[11px]">
              {item.inContext ? item.note : dict.labels.notInContext}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/* ------------------------------------------------------ 2 · forced retrieval -- */

function RetrievalBody({ dict }: { dict: GroundingCopy }) {
  return (
    <>
      <Section title={dict.labels.classification}>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="brand">{FORCED_RETRIEVAL.classifier}</Badge>
          <Badge variant="outline" className="tnum">
            {FORCED_RETRIEVAL.constraint}
          </Badge>
        </div>
        <p className="text-muted-foreground mt-3 text-[11px]">
          {dict.labels.rewrittenQuery}
        </p>
        <p className="bg-muted/50 mt-1 rounded-md px-2.5 py-1.5 text-sm">
          {FORCED_RETRIEVAL.rewrittenQuery}
        </p>
      </Section>

      <Section title={dict.labels.toolCall}>
        <ToolLine name={FORCED_RETRIEVAL.tool.name} args={FORCED_RETRIEVAL.tool.args} />
      </Section>

      <Section title={dict.labels.rowsReturned}>
        <ul className="flex flex-col gap-2">
          {FORCED_RETRIEVAL.rows.map((row) => (
            <li key={row.title} className="border-border bg-background rounded-md border px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-medium">{row.title}</span>
                <Badge variant="outline" className="tnum">
                  {row.score}
                </Badge>
              </div>
              <p className="text-muted-foreground mt-1 text-[11px]/5">{row.content}</p>
            </li>
          ))}
        </ul>
        <div className="mt-2">
          <JsonBlock label={dict.labels.rawResult} value={FORCED_RETRIEVAL.rawResult} />
        </div>
      </Section>
    </>
  );
}

/* ----------------------------------------------------------- 3 · the guards -- */

/** Stable at module scope: the overlay measures against this exact array. */
const GUARD_LINKS = [
  ...connectorLinks(GUARD_DRAFT_ACCEPTED),
  ...connectorLinks(GUARD_DRAFT_REJECTED),
];

function GuardsBody({ dict }: { dict: GroundingCopy }) {
  return (
    <>
      <div className="border-border relative border-b px-4 py-5 sm:px-5">
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)] lg:gap-14">
          <div className="flex flex-col gap-5">
            <DraftBlock draft={GUARD_DRAFT_ACCEPTED} dict={dict} />
            <DraftBlock draft={GUARD_DRAFT_REJECTED} dict={dict} />
          </div>

          <div>
            <h4 className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">
              {dict.labels.rowsHeading}
            </h4>
            <ul className="mt-2.5 flex flex-col gap-2">
              {GUARD_ROWS.map((row) => (
                <li
                  key={row.id}
                  id={row.id}
                  className="border-border bg-background rounded-md border px-2.5 py-2"
                >
                  <span className="tnum text-muted-foreground block text-[11px] break-words">
                    {row.source}
                  </span>
                  <span className="tnum text-foreground mt-0.5 block text-xs">
                    {row.value}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Decorative: every link below is also stated in text (see DraftBlock). */}
        <GuardConnectors links={GUARD_LINKS} />
      </div>

      <Section title={dict.labels.alsoChecked}>
        <ul className="flex flex-col gap-1.5">
          {GUARD_ALSO_CHECKED.map((entry) => (
            <li key={entry.code} className="text-[11px]/5">
              <span className="tnum text-foreground">{entry.code}</span>
              <span className="text-muted-foreground"> — {entry.note}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title={dict.labels.outcomeHeading}>
        <ul className="text-muted-foreground flex flex-col gap-1.5 text-sm/6">
          {GUARD_OUTCOME.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Section>
    </>
  );
}

function DraftBlock({ draft, dict }: { draft: GuardDraft; dict: GroundingCopy }) {
  const accepted = draft.verdict === "accepted";
  const amounts = amountSegments(draft);
  const rowById = new Map(GUARD_ROWS.map((row) => [row.id, row]));

  return (
    <div
      id={draft.id}
      className={cn(
        "rounded-md border px-3 py-3",
        accepted ? "border-border bg-background" : "border-destructive/40 bg-background",
      )}
    >
      <p className="text-muted-foreground flex items-center gap-1.5 text-[11px] font-semibold tracking-wide uppercase">
        {accepted ? (
          <ShieldCheck className="text-success size-3.5" aria-hidden />
        ) : (
          <AlertTriangle className="text-destructive size-3.5" aria-hidden />
        )}
        {accepted ? dict.labels.draftAccepted : dict.labels.draftRejected}
      </p>

      <p className="mt-2 text-sm/7 text-pretty">
        {draft.segments.map((segment, i) => {
          if (segment.kind === "text") {
            return <React.Fragment key={i}>{segment.text}</React.Fragment>;
          }
          const row = segment.tracesTo !== null ? rowById.get(segment.tracesTo) : undefined;
          return (
            <span
              key={segment.id}
              id={segment.id}
              className={cn(
                "tnum border-b pb-px",
                accepted
                  ? "text-brand border-brand/40"
                  : "text-destructive border-destructive/50",
              )}
            >
              {segment.text}
              <span className="sr-only">
                {" ("}
                {row
                  ? `${dict.labels.tracesTo} ${row.source}`
                  : `${dict.labels.tracesToNothing}${
                      segment.violation ? ` — ${dict.labels.violation}: ${segment.violation}` : ""
                    }`}
                {")"}
              </span>
            </span>
          );
        })}
      </p>

      {!accepted ? (
        <ul className="mt-3 flex flex-col gap-2">
          {amounts.map((segment) => (
            <li key={segment.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <Badge variant="destructive" className="tnum">
                <span className="sr-only">{dict.labels.violation}: </span>
                {segment.violation}
              </Badge>
              <span className="text-muted-foreground text-[11px]/5">
                {segment.violation ? GUARD_VIOLATION_DETAILS[segment.violation] : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {/*
        The connector-free degradation. Below `lg` the panel is one stacked
        column with no gutter to draw across, so the same relationships are
        written out. Hidden from assistive tech because each amount above
        already carries it — this is the visual substitute, not a second copy.
      */}
      <div aria-hidden className="mt-3 lg:hidden">
        <p className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">
          {dict.labels.traceListHeading}
        </p>
        <ul className="mt-1.5 flex flex-col gap-1">
          {amounts.map((segment) => {
            const row = segment.tracesTo !== null ? rowById.get(segment.tracesTo) : undefined;
            return (
              <li key={segment.id} className="tnum text-[11px]/5 break-words">
                <span className={accepted ? "text-brand" : "text-destructive"}>
                  {segment.text}
                </span>
                <span className="text-muted-foreground">
                  {" → "}
                  {row ? row.source : dict.labels.tracesToNothing}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

/* -------------------------------------------------------- 4 · the flywheel -- */

function FlywheelBody({ dict }: { dict: GroundingCopy }) {
  return (
    <>
      <Section title={dict.labels.missHeading}>
        <ToolLine name={FLYWHEEL.miss.tool.name} args={FLYWHEEL.miss.tool.args} />
        <p className="tnum text-muted-foreground mt-1.5 text-xs">{FLYWHEEL.miss.result}</p>
        <p className="border-border mt-3 border-l pl-3 text-sm/6">
          {FLYWHEEL.miss.reply}
        </p>
      </Section>

      <Section title={dict.labels.clusterHeading}>
        <div className="border-border bg-background rounded-md border px-3 py-2.5">
          <p className="text-sm font-medium">{FLYWHEEL.cluster.question}</p>
          <ul className="text-muted-foreground mt-2 flex flex-col gap-1 text-[11px]/5">
            {FLYWHEEL.cluster.examples.map((example) => (
              <li key={example}>{example}</li>
            ))}
          </ul>
          <p className="text-muted-foreground mt-3 text-[11px]">
            {dict.labels.askedLabel}{" "}
            <span className="tnum text-foreground">{FLYWHEEL.cluster.askCount}</span>
          </p>
        </div>
      </Section>

      <Section title={dict.labels.draftHeading}>
        <div className="border-border bg-background rounded-md border px-3 py-2.5">
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm font-medium">{FLYWHEEL.cluster.question}</p>
            <Badge variant="warning" className="shrink-0">
              <span className="sr-only">{dict.labels.statusLabel}: </span>
              {FLYWHEEL.cluster.status}
            </Badge>
          </div>
          <div className="border-border mt-3 rounded-md border border-dashed px-2.5 py-2">
            <p className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">
              {dict.labels.answerLabel}
            </p>
            <p className="text-muted-foreground mt-1 text-sm/6">{FLYWHEEL.answerNote}</p>
          </div>
        </div>
      </Section>
    </>
  );
}
