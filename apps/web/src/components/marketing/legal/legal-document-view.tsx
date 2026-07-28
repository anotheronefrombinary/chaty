import Link from "next/link";

import { Prose } from "@/components/ui/prose";
import type { Dictionary } from "@/lib/marketing/i18n";
import { isLegalPublished, type LegalDocument } from "@/lib/marketing/legal";

import { DraftNotice } from "./draft-notice";
import { Markdown } from "./markdown";

/**
 * One legal document — a dark header band, then the text at a 68ch measure with
 * its own contents rail inset to the left (DESIGN.md §6: editorial, left-set,
 * never a centred column of legalese).
 *
 * The body is `docs/legal/<file>.md`, parsed by `lib/marketing/md.ts`. No page
 * copy repeats the contract, so there is nothing here that can contradict it.
 *
 * Accent budget: zero `brand` buttons. A contract page is not a pitch.
 */
export function LegalDocumentView({
  doc,
  dict,
}: {
  doc: LegalDocument;
  dict: Dictionary["legal"];
}) {
  return (
    <>
      <section className="dark bg-background text-foreground">
        <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:px-8 sm:py-20">
          <Link
            href="/legal"
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring focus-visible:ring-offset-background rounded-sm text-sm transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
          >
            {dict.backToIndex}
          </Link>
          <h1 className="mt-6 max-w-[22ch] text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl">
            {doc.title}
          </h1>
          {doc.version ? (
            <p className="text-muted-foreground mt-5 text-sm">
              {dict.versionLabel} <span className="tnum">{doc.version}</span>
            </p>
          ) : null}
        </div>
      </section>

      <section className="bg-background text-foreground border-border border-t">
        <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:px-8 sm:py-20">
          <div className="lg:grid lg:grid-cols-12 lg:gap-12">
            <nav
              aria-label={dict.contentsLabel}
              className="lg:col-span-3 lg:sticky lg:top-24 lg:self-start"
            >
              <h2 className="text-muted-foreground text-xs font-medium tracking-wide">
                {dict.contentsHeading}
              </h2>
              <ul className="mt-4 space-y-2">
                {doc.outline
                  .filter((entry) => entry.level === 2)
                  .map((entry) => (
                    <li key={entry.id}>
                      <a
                        href={`#${entry.id}`}
                        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring focus-visible:ring-offset-background rounded-sm text-sm text-pretty transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none"
                      >
                        {entry.text}
                      </a>
                    </li>
                  ))}
              </ul>
            </nav>

            <div className="mt-12 lg:col-span-8 lg:col-start-5 lg:mt-0">
              {isLegalPublished() ? null : (
                <DraftNotice dict={dict} className="mb-12 max-w-[68ch]" />
              )}
              <Prose>
                <Markdown nodes={doc.nodes} placeholderPrefix={dict.placeholderPrefix} />
              </Prose>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
