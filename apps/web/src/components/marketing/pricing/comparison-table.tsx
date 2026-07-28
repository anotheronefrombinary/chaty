import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { Dictionary } from "@/lib/marketing/i18n";
import type {
  ComparisonCell,
  ComparisonGroupKey,
  ComparisonRow,
  PublicPlan,
} from "@/lib/marketing/pricing-source";

/**
 * `/pricing` band 2 — the generated comparison table (LIGHT).
 *
 * Every row here is produced by iterating the real entitlement config
 * (`PLAN_CHANNELS`, `INTEGRATION_PLATFORMS`, `PLAN_BOOLEAN_FEATURES`,
 * `PLAN_LIMIT_KEYS`) and labelled through the `lib/plan.ts` maps the dashboard
 * already uses — see `lib/marketing/pricing-source.ts`. This component only
 * decides how a cell LOOKS; it cannot invent a row, drop one, or disagree with
 * what the server grants.
 *
 * PRODUCT TRUTH — the plan tables grant `whatsapp`/`messenger`/`instagram`, but
 * `isDormantChannel()` holds all three closed until Meta App Review clears. The
 * generator flags those rows and they carry a "pending Meta review" marker next
 * to their ticks, with the footnote spelling out what dormant means. Never
 * "coming soon" — the code is built and merged.
 *
 * A11y: the ✓ / — glyphs are decorative, so every cell also carries a
 * visually-hidden word, and each plan column header is a `<th scope="col">`.
 *
 * Accent budget: no button, no brand fill — the ticks are plain foreground text
 * and the dormant marker is an `outline` badge.
 */

/** The order groups appear in — the plan facts first, then what it unlocks. */
const GROUP_ORDER: readonly ComparisonGroupKey[] = [
  "plan",
  "channels",
  "integrations",
  "features",
  "limits",
];

export function ComparisonTable({
  plans,
  rows,
  dict,
}: {
  plans: readonly PublicPlan[];
  rows: readonly ComparisonRow[];
  dict: Dictionary["pricing"]["compare"];
}) {
  return (
    <section
      id="compare"
      aria-labelledby="compare-heading"
      className="bg-background text-foreground border-border border-t scroll-mt-16"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="grid gap-8 lg:grid-cols-12 lg:gap-12">
          <header className="lg:col-span-6">
            <h2
              id="compare-heading"
              className="text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
            >
              {dict.heading}
            </h2>
          </header>
          <p className="text-muted-foreground max-w-[56ch] self-end text-pretty lg:col-span-5 lg:col-start-8">
            {dict.lede}
          </p>
        </div>

        {/* The table is the one element on this page that cannot reflow: four
            columns of entitlements have a real minimum width. So it scrolls
            horizontally inside its own container (never the page body), and
            the feature column pins to the left edge so a row never loses its
            label. The pinned cells carry a 1px border, not a shadow
            (DESIGN.md §4). */}
        <div className="border-border mt-12 rounded-xl border">
          <Table className="min-w-[44rem]">
            <TableHeader>
              <TableRow>
                <TableHead
                  scope="col"
                  className="bg-background border-border sticky left-0 z-10 w-[40%] border-r px-4"
                >
                  {dict.featureColumn}
                </TableHead>
                {plans.map((plan) => (
                  <TableHead key={plan.id} scope="col" className="px-4">
                    {plan.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>

            {GROUP_ORDER.map((group) => {
              const groupRows = rows.filter((row) => row.group === group);
              if (groupRows.length === 0) return null;
              return (
                <TableBody key={group}>
                  <TableRow className="hover:bg-transparent">
                    <TableCell
                      colSpan={plans.length + 1}
                      className="bg-muted/40 text-muted-foreground px-4 py-2 text-xs font-medium tracking-wide uppercase"
                    >
                      {dict.groups[group]}
                    </TableCell>
                  </TableRow>

                  {groupRows.map((row) => (
                    <TableRow key={row.key}>
                      <TableCell className="bg-background border-border sticky left-0 z-10 border-r px-4 py-3 text-[0.95rem] text-pretty">
                        {row.label}
                        {row.pendingMetaReview ? (
                          <Badge
                            variant="outline"
                            className="text-muted-foreground ml-2 align-middle"
                          >
                            {dict.pendingMeta}
                          </Badge>
                        ) : null}
                      </TableCell>
                      {row.cells.map((cell, index) => (
                        <TableCell
                          key={plans[index]?.id ?? index}
                          className="px-4 py-3"
                        >
                          <Cell cell={cell} dict={dict} />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              );
            })}
          </Table>
        </div>

        <p className="text-muted-foreground mt-6 max-w-[80ch] text-sm text-pretty">
          {dict.pendingNote}
        </p>
      </div>
    </section>
  );
}

function Cell({
  cell,
  dict,
}: {
  cell: ComparisonCell;
  dict: Dictionary["pricing"]["compare"];
}) {
  if (cell.kind === "value") {
    return <span className="tnum text-[0.95rem]">{cell.text}</span>;
  }
  const included = cell.kind === "included";
  return (
    <>
      <span aria-hidden className={included ? "" : "text-muted-foreground"}>
        {included ? "✓" : "—"}
      </span>
      <span className="sr-only">
        {included ? dict.included : dict.notIncluded}
      </span>
    </>
  );
}
