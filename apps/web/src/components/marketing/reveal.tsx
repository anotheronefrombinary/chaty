"use client";

import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * The single scroll-reveal on the marketing site (DESIGN.md §5: 12px rise,
 * 60ms stagger, marketing only — never in the console, where data appears
 * instantly).
 *
 * CONTRACT — content is visible by default and is NEVER gated behind a
 * transition. The markup this renders carries no hidden state: with JavaScript
 * off, mid-hydration, or under `prefers-reduced-motion`, the children are just
 * there. The animation class is added by the client only for elements that
 * started BELOW the fold, and only when they scroll into view — so nothing
 * already on screen flashes, and nothing can be left invisible by a failed
 * observer.
 *
 * `.chaty-reveal` and its keyframes already live in `globals.css`; the global
 * reduced-motion block collapses both its duration and its delay, so even a
 * mis-timed reveal cannot hide text.
 */
export function Reveal({
  children,
  /** Position in a stagger group — delay is `index * 60ms`. */
  index = 0,
  className,
  as: Component = "div",
}: {
  children: React.ReactNode;
  index?: number;
  className?: string;
  as?: "div" | "li" | "section";
}) {
  const ref = React.useRef<HTMLElement | null>(null);
  const [revealing, setRevealing] = React.useState(false);

  React.useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    // Only animate what the visitor has not seen yet. An element already in (or
    // above) the viewport at mount stays exactly as the server rendered it.
    if (element.getBoundingClientRect().top < window.innerHeight) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setRevealing(true);
          observer.disconnect();
        }
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return React.createElement(
    Component,
    {
      ref: ref as React.Ref<never>,
      className: cn(revealing && "chaty-reveal", className),
      style: revealing
        ? ({ "--reveal-delay": `${index * 60}ms` } as React.CSSProperties)
        : undefined,
    },
    children,
  );
}
