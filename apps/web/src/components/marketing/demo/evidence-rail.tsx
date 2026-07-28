import type { CSSProperties } from "react";
import { ShieldCheck } from "lucide-react";

import type { Dictionary } from "@/lib/marketing/i18n";
import type { DemoTurn } from "@/lib/marketing/demo-script";
import { cn } from "@/lib/utils";

/**
 * The evidence rail — the reason the hero is a demo and not a screenshot.
 *
 * For each agent turn it prints the tool that ran, the rows that came back, and
 * the §16.4 guard stamp, and it marks the rows the reply actually quoted. The
 * refusal beat is the payoff: a tool that returned nothing, and therefore an
 * answer that was declined rather than invented.
 *
 * SERVER component, staged by the same `--turn-delay` values as the transcript,
 * so an entry lands with its reply instead of drifting away from it.
 */
export function EvidenceRail({
  script,
  delays,
  dict,
}: {
  script: readonly DemoTurn[];
  delays: readonly number[];
  dict: Dictionary["home"]["demo"];
}) {
  const entries = script
    .map((turn, i) => ({ turn, delay: delays[i] ?? 0 }))
    .filter((entry) => entry.turn.tool !== undefined);

  return (
    <div className="p-4 sm:p-5">
      {/* <h2>, not <h3>: the hero band's <h1> is the only heading above this
          on the homepage, and a level-3 there would skip a level. Its size is
          a typographic decision, not a structural one. */}
      <h2 className="text-sm font-semibold">{dict.evidenceHeading}</h2>
      <p className="mt-1 max-w-[46ch] text-xs/5 text-muted-foreground">
        {dict.evidenceIntro}
      </p>

      <ol className="mt-4 flex flex-col gap-4">
        {entries.map(({ turn, delay }, i) => {
          const tool = turn.tool!;
          const cites = new Set(turn.cites ?? []);
          return (
            <li
              key={i}
              className="chaty-turn-in border-t border-border pt-4 first:border-t-0 first:pt-0"
              style={{ "--turn-delay": `${delay}ms` } as CSSProperties}
            >
              <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                {dict.toolLabel}
              </p>
              <p className="tnum mt-1 text-xs break-words text-foreground">
                {tool.name}
                <span className="text-muted-foreground"> {tool.args}</span>
              </p>

              <p className="mt-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                {dict.rowsLabel}
              </p>
              {tool.rows.length === 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {dict.noRows}
                  {tool.emptyNote ? ` — ${tool.emptyNote}` : null}
                </p>
              ) : (
                <ul className="mt-1 flex flex-col gap-1.5">
                  {tool.rows.map((row, rowIndex) => {
                    const quoted = cites.has(rowIndex);
                    return (
                      <li
                        key={rowIndex}
                        className={cn(
                          "border-l-2 pl-2",
                          quoted
                            ? "border-brand"
                            : "border-border text-muted-foreground",
                        )}
                      >
                        {quoted ? (
                          <span className="sr-only">{dict.cited} </span>
                        ) : null}
                        <span className="block text-[11px] break-words">
                          {row.source}
                        </span>
                        <span className="tnum mt-0.5 flex flex-wrap items-baseline gap-x-2 text-xs">
                          <span
                            className={cn(quoted ? "text-foreground" : undefined)}
                          >
                            {row.value}
                          </span>
                          {row.score ? (
                            <span className="text-[11px] text-muted-foreground">
                              {row.score}
                            </span>
                          ) : null}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}

              {turn.guard ? (
                <p className="mt-3 flex items-start gap-1.5 text-xs/5 text-muted-foreground">
                  <ShieldCheck
                    className="mt-0.5 size-3.5 shrink-0 text-success"
                    aria-hidden
                  />
                  <span>
                    <span className="sr-only">{dict.guardLabel}: </span>
                    {turn.guard}
                  </span>
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
