"use client";

import * as React from "react";

import type { ConnectorLink } from "@/lib/marketing/grounding";

/**
 * The drawing that makes §16.4 visible: a 1px `--brand` stroke from each money
 * amount in a draft to the exact tool-result row it traces to — and, on the
 * refused draft, a `--destructive` stroke that terminates in nothing.
 *
 * Deliberately measured rather than hand-placed: the endpoints are the real
 * boxes of the real spans, so the drawing cannot drift from the text at any
 * width, font size or zoom level.
 *
 * CONTRACT
 *   - Decorative. Every connector is duplicated as text (a visually-hidden
 *     "traces to …" inside the amount, plus a visible list below `lg`), so
 *     `aria-hidden` here costs a screen reader nothing.
 *   - Large screens only. Below `lg` the panel is a stacked column and there is
 *     no gutter to draw across, so nothing is measured or rendered.
 *   - `prefers-reduced-motion`: drawn at its end state on the first paint after
 *     mount — no stroke animation at all, not a faster one.
 *   - Flat: a stroke is not elevation. No filters, no glow, no shadow.
 */
export function GuardConnectors({ links }: { links: readonly ConnectorLink[] }) {
  const svgRef = React.useRef<SVGSVGElement | null>(null);
  const [paths, setPaths] = React.useState<
    readonly { key: string; d: string; tone: ConnectorLink["tone"]; landed: boolean }[]
  >([]);
  const [drawn, setDrawn] = React.useState(false);

  React.useEffect(() => {
    const svg = svgRef.current;
    const container = svg?.parentElement;
    if (!svg || !container) return;

    const wide = window.matchMedia("(min-width: 1024px)");
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");

    let alive = true;
    const measure = () => {
      if (!alive) return;
      if (!wide.matches) {
        // Below `lg` the panel is a stacked column: nothing to draw across.
        setPaths((previous) => (previous.length === 0 ? previous : []));
        return;
      }
      const box = container.getBoundingClientRect();
      const next: { key: string; d: string; tone: ConnectorLink["tone"]; landed: boolean }[] =
        [];

      // A connector that traces to nothing must also TOUCH nothing: it may run
      // no further than the gutter in front of the rows column.
      const rowLefts = links
        .map((link) => (link.to !== null ? document.getElementById(link.to) : null))
        .filter((element): element is HTMLElement => element !== null)
        .map((element) => element.getBoundingClientRect().left - box.left);
      const deadEndLimit =
        rowLefts.length > 0 ? Math.min(...rowLefts) - 24 : box.width * 0.6;

      for (const link of links) {
        const fromEl = document.getElementById(link.from);
        if (!fromEl) continue;
        const from = fromEl.getBoundingClientRect();
        const x1 = from.right - box.left + 4;
        const y1 = from.top + from.height / 2 - box.top;

        let x2: number;
        let y2: number;
        let landed: boolean;
        if (link.to !== null) {
          const toEl = document.getElementById(link.to);
          if (!toEl) continue;
          const to = toEl.getBoundingClientRect();
          x2 = to.left - box.left - 6;
          // Aim at the row's first line rather than its centre — that is where
          // the source id sits, and a tall row would otherwise pull the curve
          // visually away from the thing it names.
          y2 = to.top - box.top + Math.min(to.height / 2, 14);
          landed = true;
        } else {
          // Terminates in nothing: it sets off across the gutter and simply
          // stops. There is no row to reach.
          x2 = Math.min(x1 + Math.max(40, (box.width - x1) * 0.3), deadEndLimit);
          y2 = y1;
          landed = false;
        }
        if (x2 <= x1) continue;
        const bend = Math.max(24, (x2 - x1) / 2);
        next.push({
          key: link.from,
          tone: link.tone,
          landed,
          d: `M ${round(x1)} ${round(y1)} C ${round(x1 + bend)} ${round(y1)}, ${round(
            x2 - bend,
          )} ${round(y2)}, ${round(x2)} ${round(y2)}`,
        });
      }
      setPaths(next);
    };

    measure();

    // Reduced motion: end state immediately. Otherwise the strokes draw when the
    // panel has actually been scrolled to — the band's one piece of motion.
    let stopWatching: (() => void) | undefined;
    if (calm.matches) {
      setDrawn(true);
    } else {
      const io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              setDrawn(true);
              io.disconnect();
            }
          }
        },
        { threshold: 0.35 },
      );
      io.observe(container);
      stopWatching = () => io.disconnect();
    }

    const ro = new ResizeObserver(measure);
    ro.observe(container);
    window.addEventListener("resize", measure);
    wide.addEventListener("change", measure);
    // Web fonts land after first paint and move every box under them.
    document.fonts?.ready.then(measure).catch(() => {});

    return () => {
      alive = false;
      ro.disconnect();
      window.removeEventListener("resize", measure);
      wide.removeEventListener("change", measure);
      stopWatching?.();
    };
  }, [links]);

  return (
    <svg
      ref={svgRef}
      aria-hidden
      focusable="false"
      className="pointer-events-none absolute inset-0 hidden h-full w-full lg:block"
    >
      {paths.map((path, i) => (
        <g key={path.key}>
          <path
            d={path.d}
            fill="none"
            strokeWidth={1}
            strokeLinecap="round"
            className={[
              "transition-[stroke-dashoffset] duration-700 ease-out motion-reduce:transition-none",
              path.tone === "brand" ? "stroke-brand" : "stroke-destructive",
            ].join(" ")}
            pathLength={1}
            strokeDasharray={1}
            strokeDashoffset={drawn ? 0 : 1}
            style={{ transitionDelay: `${i * 120}ms` }}
          />
          {path.landed ? (
            <circle
              r={2}
              cx={endX(path.d)}
              cy={endY(path.d)}
              className="fill-brand transition-opacity duration-300 motion-reduce:transition-none"
              style={{ opacity: drawn ? 1 : 0, transitionDelay: `${i * 120 + 600}ms` }}
            />
          ) : null}
        </g>
      ))}
    </svg>
  );
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Last coordinate pair of the cubic — the terminal dot sits on it. */
function endPoint(d: string): [number, number] {
  const parts = d.trim().split(/[\s,]+/);
  const y = Number(parts[parts.length - 1]);
  const x = Number(parts[parts.length - 2]);
  return [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0];
}
function endX(d: string): number {
  return endPoint(d)[0];
}
function endY(d: string): number {
  return endPoint(d)[1];
}
