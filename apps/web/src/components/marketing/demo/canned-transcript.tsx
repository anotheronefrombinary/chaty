import type { CSSProperties } from "react";

import type { Dictionary } from "@/lib/marketing/i18n";
import type { DemoTurn } from "@/lib/marketing/demo-script";
import { cn } from "@/lib/utils";

/**
 * The scripted transcript — a SERVER component with pure-CSS staging.
 *
 * Every turn is in the DOM at first paint; `.chaty-turn-in` + a per-turn
 * `--turn-delay` only stage when it becomes visible. That buys, for free:
 * no client JS in the hero, a working no-JS render, a reduced-motion render
 * (the global media query collapses both duration AND delay), and a fully
 * static HTML payload.
 *
 * A11y: this is a transcript, not a live region. The content does not change
 * after paint, so there is deliberately NO `aria-live` — announcing staged CSS
 * would machine-gun a screen reader with text it can already read in order.
 * Speaker attribution is carried by visually-hidden labels, and the typing dots
 * are decoration (`aria-hidden`).
 */
export function CannedTranscript({
  script,
  delays,
  dict,
}: {
  script: readonly DemoTurn[];
  /** Cumulative start offsets from `stageDelays()` — never hand-written. */
  delays: readonly number[];
  dict: Dictionary["home"]["demo"];
}) {
  return (
    <ol
      aria-label={dict.transcriptLabel}
      className="flex flex-col gap-3 p-4 sm:p-5"
    >
      {script.map((turn, i) => {
        const isCustomer = turn.role === "customer";
        return (
          <li
            key={i}
            className={cn(
              "chaty-turn-in flex",
              isCustomer ? "justify-end" : "justify-start",
            )}
            style={{ "--turn-delay": `${delays[i] ?? 0}ms` } as CSSProperties}
          >
            <div
              className={cn(
                "max-w-[88%] rounded-lg border px-3 py-2 text-sm/6 text-pretty",
                isCustomer
                  ? "border-border bg-secondary text-secondary-foreground"
                  : "border-border bg-background text-foreground",
              )}
            >
              <span className="sr-only">
                {isCustomer ? dict.speakerCustomer : dict.speakerAgent}:{" "}
              </span>
              {!isCustomer ? <TypingDots /> : null}
              {turn.text}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The composing marker on an agent bubble. Decorative only — it never claims a
 * state the page cannot have (nothing is streaming here), so it is static and
 * hidden from assistive tech. The one animated element on this page is the
 * signature pulse on the live-demo control.
 */
function TypingDots() {
  return (
    <span aria-hidden className="mb-1.5 flex items-center gap-1">
      <span className="size-1 rounded-full bg-brand/80" />
      <span className="size-1 rounded-full bg-brand/50" />
      <span className="size-1 rounded-full bg-brand/30" />
    </span>
  );
}
