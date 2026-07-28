import { ShieldCheck } from "lucide-react";

import { Reveal } from "@/components/marketing/reveal";
import { CopyField } from "@/components/settings/copy-field";
import {
  INGEST_EXAMPLE_URL,
  WHY_BEAT_QUESTION,
  WHY_BEAT_TURN,
  marketingEmbedSnippet,
} from "@/lib/marketing/home";
import type { Dictionary } from "@/lib/marketing/i18n";

/**
 * Homepage band 4 — from a website to a live agent (LIGHT).
 *
 * TOPOLOGY — a horizontal rail: one hairline across the band, three beats
 * hanging from it at staggered vertical offsets (a drop line each), so the eye
 * travels left-to-right and the column heights never line up into a card grid.
 *
 * Numbers are EARNED here, and nowhere else on the page: this genuinely is a
 * sequence — ingest, then verify, then embed — so `01/02/03` scaffolding is
 * information rather than decoration.
 *
 * Each beat carries a REAL artifact, not an illustration:
 *   - the ingest field as the dashboard renders it (inert here, and marked so);
 *   - a compressed "Why this answer" built from the same hero-script turn the
 *     evidence rail shows, so both bands quote one product at one price;
 *   - the LITERAL embed snippet from `lib/widget/embed.ts` — the same function
 *     the settings page and the onboarding email call — with the same
 *     `CopyField` copy control the dashboard uses.
 */
export function SetupRail({ dict }: { dict: Dictionary["home"]["setup"] }) {
  const snippet = marketingEmbedSnippet();

  return (
    <section
      aria-labelledby="setup-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <header className="max-w-[54ch]">
          <p className="text-brand text-sm font-medium">{dict.eyebrow}</p>
          <h2
            id="setup-heading"
            className="mt-5 text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
          >
            {dict.heading}
          </h2>
          <p className="text-muted-foreground mt-6 text-lg text-pretty">
            {dict.lede}
          </p>
        </header>

        {/* The rail itself: one hairline, three drops. */}
        <ol className="border-border mt-14 grid gap-14 border-t lg:mt-20 lg:grid-cols-3 lg:gap-10">
          <Beat
            index={0}
            drop="lg:h-6"
            title={dict.beats.ingest.title}
            body={dict.beats.ingest.body}
          >
            <IngestField dict={dict} />
          </Beat>

          <Beat
            index={1}
            drop="lg:h-16"
            title={dict.beats.why.title}
            body={dict.beats.why.body}
          >
            <WhyArtifact dict={dict} />
          </Beat>

          <Beat
            index={2}
            drop="lg:h-28"
            title={dict.beats.embed.title}
            body={dict.beats.embed.body}
          >
            <div>
              <CopyField value={snippet} copyLabel={dict.copyLabel} block />
              <p className="text-muted-foreground mt-3 text-sm text-pretty">
                {dict.snippetNote}
              </p>
            </div>
          </Beat>
        </ol>
      </div>
    </section>
  );
}

function Beat({
  index,
  drop,
  title,
  body,
  children,
}: {
  index: number;
  /** Height of this beat's drop line — the stagger. */
  drop: string;
  title: string;
  body: string;
  children: React.ReactNode;
}) {
  return (
    <Reveal as="li" index={index} className="flex flex-col">
      {/* The drop from the rail. Hidden below lg, where the beats stack. */}
      <span
        aria-hidden
        className={`bg-border ml-3 hidden w-px lg:block ${drop}`}
      />
      <div className="pt-6 lg:pt-4">
        <p className="tnum text-muted-foreground text-sm">
          {String(index + 1).padStart(2, "0")}
        </p>
        <h3 className="mt-3 text-lg font-semibold tracking-tight">{title}</h3>
        <p className="text-muted-foreground mt-3 max-w-[46ch] text-pretty">
          {body}
        </p>
        <div className="mt-6">{children}</div>
      </div>
    </Reveal>
  );
}

/**
 * The knowledge-ingest field as it looks in the dashboard. It is INERT — a
 * marketing page must not ship a control that does nothing — so the facsimile
 * is hidden from assistive tech and a sentence describes it instead.
 */
function IngestField({ dict }: { dict: Dictionary["home"]["setup"] }) {
  return (
    <div>
      <p className="sr-only">{dict.ingestAlt}</p>
      <div aria-hidden>
        <p className="text-muted-foreground text-xs font-medium">
          {dict.ingestFieldLabel}
        </p>
        <div className="mt-2 flex items-center gap-2">
          <span className="border-input bg-muted/40 text-foreground flex h-9 min-w-0 flex-1 items-center overflow-hidden rounded-md border px-3 font-mono text-xs whitespace-nowrap">
            {INGEST_EXAMPLE_URL}
          </span>
          <span className="border-input text-muted-foreground flex h-9 shrink-0 items-center rounded-md border px-3 text-sm font-medium">
            {dict.ingestAction}
          </span>
        </div>
      </div>
    </div>
  );
}

/** A compressed re-cut of `components/playground/why-panel.tsx`. */
function WhyArtifact({ dict }: { dict: Dictionary["home"]["setup"] }) {
  const tool = WHY_BEAT_TURN.tool;
  const cites = new Set(WHY_BEAT_TURN.cites ?? []);

  return (
    <figure className="border-border rounded-xl border">
      <figcaption className="border-border text-muted-foreground border-b px-3 py-2 text-xs font-medium tracking-wide uppercase">
        {dict.whyPanelLabel}
      </figcaption>
      <div className="flex flex-col gap-3 px-3 py-3">
        <p className="text-sm text-pretty">
          <span className="text-muted-foreground block text-xs">
            {dict.whyQuestionLabel}
          </span>
          {WHY_BEAT_QUESTION}
        </p>

        {tool ? (
          <>
            <p className="text-xs">
              <span className="text-muted-foreground block">
                {dict.whyToolLabel}
              </span>
              <code className="text-foreground font-mono break-all">
                {tool.name}
              </code>
            </p>
            <div>
              <p className="text-muted-foreground text-xs">
                {dict.whyRowsLabel}
              </p>
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {tool.rows.map((row, index) => (
                  <li
                    key={row.source}
                    className={
                      cites.has(index)
                        ? "border-brand border-l-2 pl-2"
                        : "border-border text-muted-foreground border-l-2 pl-2"
                    }
                  >
                    <span className="block text-[11px] break-words">
                      {row.source}
                    </span>
                    <span className="tnum block text-xs">{row.value}</span>
                  </li>
                ))}
              </ul>
            </div>
          </>
        ) : null}

        {WHY_BEAT_TURN.guard ? (
          <p className="text-muted-foreground flex items-start gap-1.5 text-xs/5">
            <ShieldCheck
              className="text-success mt-0.5 size-3.5 shrink-0"
              aria-hidden
            />
            <span>
              <span className="sr-only">{dict.whyGuardLabel}: </span>
              {WHY_BEAT_TURN.guard}
            </span>
          </p>
        ) : null}
      </div>
    </figure>
  );
}
