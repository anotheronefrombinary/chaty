import {
  BRAND_MARK_PATHS,
  BRAND_MARK_SIZE,
  BRAND_MARK_STROKE_WIDTH,
} from "@/lib/marketing/brand-mark";
import { cn } from "@/lib/utils";

/**
 * The chaty wordmark: an inline SVG mark + the name set in Geist.
 *
 * Inline (not an <img>) so it inherits `currentColor` — the same component
 * works on the light bands, inside a forced-dark section and in the footer with
 * no second asset and no theme-swapped file. Strokes only, no fills, no shadow
 * (DESIGN.md §4).
 *
 * The geometry lives in `lib/marketing/brand-mark.ts` so this component, the
 * favicon (`app/icon.svg`), the touch icon and the OG card all draw the same
 * mark. Replaces the `MessageSquareText` lucide stand-in used as a logo.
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
        viewBox={`0 0 ${BRAND_MARK_SIZE} ${BRAND_MARK_SIZE}`}
        fill="none"
        stroke="currentColor"
        strokeWidth={BRAND_MARK_STROKE_WIDTH}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn("size-5 shrink-0", markClassName)}
        aria-hidden
        focusable="false"
      >
        {BRAND_MARK_PATHS.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
      {showName ? <span>chaty</span> : <span className="sr-only">chaty</span>}
    </span>
  );
}
