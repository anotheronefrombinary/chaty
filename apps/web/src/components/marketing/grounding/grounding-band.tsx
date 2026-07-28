import { MechanismIndex } from "@/components/marketing/grounding/mechanism-index";
import { TracePanel } from "@/components/marketing/grounding/trace-panel";
import { GROUNDING_MECHANISMS } from "@/lib/marketing/grounding";
import type { Dictionary } from "@/lib/marketing/i18n";

/**
 * Homepage band 2 — "It can't make things up" (DARK). The differentiator.
 *
 * Everyone selling AI support asserts groundedness; chaty can show the parts.
 * So this band is not an illustration: it is the real playground Trace panel,
 * re-cut, walking the four mechanisms in the order the run loop executes them,
 * with the real tool names, the real scored rows and the real §16.4 violation
 * codes (all CI-checked against `packages/agent` by `grounding.test.ts`).
 *
 * TOPOLOGY — sticky index beside a stack. Distinct from every other band on the
 * page: the hero is a split, the fact rail is hairlines, the ledger is a table.
 * The four panels are in normal flow, so a visitor with JavaScript disabled
 * reads all four; the client bundle only adds the scroll-linked highlight and
 * the connector drawing.
 *
 * DARK via `<section className="dark">` — `.dark` is a plain class rule and the
 * dark variant is `&:where(.dark, .dark *)`, so the subtree simply re-resolves
 * the same tokens. No new CSS, no new colors, `--brand-hue` still the only knob.
 *
 * Accent budget: no Button at all here. The brand appears as a hairline on the
 * active index item and as the connector stroke — the two things it is for.
 */
export function GroundingBand({ dict }: { dict: Dictionary["home"]["grounding"] }) {
  return (
    <section
      aria-labelledby="grounding-heading"
      className="dark bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24 lg:py-32">
        <header className="max-w-[46ch]">
          <p className="text-brand text-sm font-medium">{dict.eyebrow}</p>
          <h2 id="grounding-heading" className="display mt-5">
            {dict.heading}
          </h2>
          <p className="text-muted-foreground mt-6 max-w-[56ch] text-lg text-pretty">
            {dict.subhead}
          </p>
        </header>

        <div className="mt-14 grid gap-10 lg:mt-20 lg:grid-cols-12 lg:gap-12 xl:gap-16">
          <MechanismIndex dict={dict} className="lg:col-span-3" />

          <ol className="flex flex-col gap-12 lg:col-span-9 lg:gap-20">
            {GROUNDING_MECHANISMS.map((mechanism) => (
              <li
                key={mechanism.id}
                id={mechanism.id}
                // Focusable so the index anchors land focus on the panel they
                // name, not just the scroll position.
                tabIndex={-1}
                className="focus-visible:ring-ring focus-visible:ring-offset-background scroll-mt-24 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-offset-2 lg:scroll-mt-28"
              >
                <TracePanel mechanism={mechanism} dict={dict} />
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
