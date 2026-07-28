import { cn } from "@/lib/utils";

/**
 * The chaty wordmark: an inline SVG mark + the name set in Geist.
 *
 * Inline (not an <img>) so it inherits `currentColor` — the same component
 * works on the light bands, inside a forced-dark section and in the footer with
 * no second asset and no theme-swapped file. Strokes only, no fills, no shadow
 * (DESIGN.md §4). The mark reads as an answer bubble whose lines resolve into a
 * check: the product's whole claim in 24×24.
 *
 * Replaces the `MessageSquareText` lucide stand-in used as a logo today.
 */
export function Wordmark({
  className,
  markClassName,
  showName = true,
}: {
  className?: string;
  markClassName?: string;
  showName?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-2 text-base font-semibold tracking-tight",
        className,
      )}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn("size-5 shrink-0", markClassName)}
        aria-hidden
        focusable="false"
      >
        <rect x="3.25" y="4" width="17.5" height="13" rx="3.25" />
        <path d="M8.75 17v3.05a.6.6 0 0 0 .97.47L13.9 17" />
        <path d="M7.5 9h6.25" />
        <path d="M7.5 12.25h3.5" />
        <path d="M13.4 12.4l1.35 1.35 2.75-3" />
      </svg>
      {showName ? <span>chaty</span> : <span className="sr-only">chaty</span>}
    </span>
  );
}
