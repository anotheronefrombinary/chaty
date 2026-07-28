import Link from "next/link";

import { Button, buttonLinkFocus } from "@/components/ui/button";
import type { Dictionary } from "@/lib/marketing/i18n";

/**
 * Homepage band 8 — the close (DARK, running straight into the footer).
 *
 * TOPOLOGY — one oversized left-set statement at `.display` scale with the
 * supporting line and the action stacked under its left edge. No card, no
 * panel, no centred stack: the band is a full-width dark plate that shares its
 * surface with the footer below it, so the page ends on one continuous field
 * rather than a boxed call to action.
 *
 * Accent budget: this is the SECOND AND LAST `variant="brand"` button on the
 * homepage (the hero has the first, ~6 screens up). Everything between them is
 * outline, ghost, link or a badge.
 */
export function CloseBand({ dict }: { dict: Dictionary["home"]["close"] }) {
  return (
    <section
      aria-labelledby="close-heading"
      className="dark bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-24 sm:px-8 sm:py-28 lg:py-32">
        <h2 id="close-heading" className="display max-w-[16ch]">
          {dict.heading}
        </h2>
        <p className="text-muted-foreground mt-8 max-w-[54ch] text-lg text-pretty">
          {dict.body}
        </p>
        <div className="mt-10">
          <Link href="/signup" className={`inline-block ${buttonLinkFocus}`}>
            <Button variant="brand" size="lg">
              {dict.cta}
            </Button>
          </Link>
        </div>
        <p className="text-muted-foreground mt-6 max-w-[48ch] text-sm text-pretty">
          {dict.note}
        </p>
      </div>
    </section>
  );
}
