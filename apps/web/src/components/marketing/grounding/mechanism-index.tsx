"use client";

import * as React from "react";

import { GROUNDING_MECHANISMS } from "@/lib/marketing/grounding";
import type { Dictionary } from "@/lib/marketing/i18n";
import { cn } from "@/lib/utils";

/**
 * The band's step control: four mechanism names, no icons, no numbers.
 *
 * They are ANCHORS, not buttons. That is the whole a11y story for free —
 * keyboard-reachable, operable with JavaScript disabled, announced as links to
 * the panels they name, and shareable as a URL fragment. The only thing the
 * client bundle adds is the scroll-linked highlight: an IntersectionObserver
 * marks whichever panel currently owns the viewport, so the index advances as
 * you scroll and the anchors advance the scroll.
 *
 * Sticky at `lg`; a plain list above it (where the panels stack and there is no
 * column to sit beside).
 */
export function MechanismIndex({
  dict,
  className,
}: {
  dict: Dictionary["home"]["grounding"];
  className?: string;
}) {
  const [activeId, setActiveId] = React.useState<string>(
    GROUNDING_MECHANISMS[0]!.id,
  );

  React.useEffect(() => {
    const panels = GROUNDING_MECHANISMS.map((mechanism) =>
      document.getElementById(mechanism.id),
    ).filter((element): element is HTMLElement => element !== null);
    if (panels.length === 0) return;

    // A band of the viewport around the reading line owns the highlight: the
    // topmost panel intersecting it wins, so a short panel below a tall one
    // cannot steal it.
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveId(visible[0].target.id);
      },
      { rootMargin: "-30% 0px -55% 0px", threshold: 0 },
    );
    for (const panel of panels) io.observe(panel);
    return () => io.disconnect();
  }, []);

  return (
    <nav aria-label={dict.indexLabel} className={className}>
      <ol className="flex flex-col lg:sticky lg:top-24">
        {GROUNDING_MECHANISMS.map((mechanism) => {
          const copy = dict.mechanisms[mechanism.kind];
          const active = mechanism.id === activeId;
          return (
            <li key={mechanism.id}>
              <a
                href={`#${mechanism.id}`}
                aria-current={active ? "true" : undefined}
                className={cn(
                  "block border-l py-3 pl-4 text-sm transition-colors duration-150",
                  "focus-visible:ring-ring focus-visible:ring-offset-background rounded-r-sm outline-none focus-visible:ring-2 focus-visible:ring-offset-2",
                  active
                    ? "border-brand text-foreground font-medium"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {copy.name}
              </a>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
