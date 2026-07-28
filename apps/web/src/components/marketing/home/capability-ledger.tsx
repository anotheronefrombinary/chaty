import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  LEDGER_ROWS,
  PENDING_LEDGER_ROWS,
} from "@/lib/marketing/home";
import type { Dictionary } from "@/lib/marketing/i18n";
import { featureLabel } from "@/lib/plan";

/**
 * Homepage band 3 — what actually runs today (LIGHT).
 *
 * TOPOLOGY — an editorial masthead (lede left, aside set opposite it) over a
 * full-width SPEC SHEET on the shared `ui/table.tsx`. A table is the honest
 * container for a mixed shipped/dormant surface: a feature grid would have to
 * either hide the Meta channels or pretend they are live, and a spec sheet can
 * simply say what each line's status is. It is also the only table on the page.
 *
 * PRODUCT TRUTH — everything in the first group is shipped and reachable today.
 * WhatsApp, Messenger and Instagram are BUILT and dormant behind Meta App
 * Review (`isDormantChannel()`), so they sit in a visually demoted group badged
 * "Built — waiting on Meta App Review" — never "coming soon".
 *
 * Accent budget: no button, no brand fill. Status carries a `success` tint (a
 * status role, not the brand) and the dormant group an `outline` badge.
 */
export function CapabilityLedger({
  dict,
}: {
  dict: Dictionary["home"]["ledger"];
}) {
  return (
    <section
      aria-labelledby="ledger-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="grid gap-8 lg:grid-cols-12 lg:gap-12">
          <header className="lg:col-span-7">
            <p className="text-brand text-sm font-medium">{dict.eyebrow}</p>
            <h2
              id="ledger-heading"
              className="mt-5 text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
            >
              {dict.heading}
            </h2>
            <p className="text-muted-foreground mt-6 max-w-[60ch] text-lg text-pretty">
              {dict.lede}
            </p>
          </header>
          <p className="text-muted-foreground max-w-[42ch] self-end text-sm text-pretty lg:col-span-4 lg:col-start-9">
            {dict.aside}
          </p>
        </div>

        {/* A three-column spec sheet has a real minimum width: below it the
            rows stop being scannable. So it scrolls inside its own container
            (never the page body). No pinned column here — unlike the pricing
            comparison, the demoted group is a translucent tint, and a sticky
            cell over it would show the scrolled rows through. */}
        <div className="border-border mt-12 rounded-xl border lg:mt-16">
          <Table className="min-w-[36rem]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-[52%] px-4">
                  {dict.columns.capability}
                </TableHead>
                <TableHead className="px-4">{dict.columns.where}</TableHead>
                <TableHead className="px-4">{dict.columns.status}</TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {LEDGER_ROWS.map((row) => (
                <TableRow key={row.key}>
                  <TableCell className="px-4 py-4 text-[0.95rem] text-pretty">
                    {dict.rows[row.key]}
                  </TableCell>
                  <TableCell className="text-muted-foreground px-4 py-4 text-sm">
                    {row.where}
                  </TableCell>
                  <TableCell className="px-4 py-4">
                    <Badge variant="success">{dict.statusLive}</Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>

            {/* The demoted group: finished, switched off, and saying so. */}
            <TableBody className="bg-muted/40">
              <TableRow>
                <TableCell
                  colSpan={2}
                  className="px-4 pt-5 pb-2 text-sm font-medium"
                >
                  {dict.pendingHeading}
                </TableCell>
                <TableCell className="px-4 pt-5 pb-2">
                  <Badge variant="outline" className="text-muted-foreground">
                    {dict.pendingStatus}
                  </Badge>
                </TableCell>
              </TableRow>
              {PENDING_LEDGER_ROWS.map((row) => (
                <TableRow key={row.platform} className="border-0">
                  <TableCell className="text-muted-foreground px-4 py-1.5 text-[0.95rem]">
                    {featureLabel(row.platform)}
                  </TableCell>
                  <TableCell className="text-muted-foreground px-4 py-1.5 text-sm">
                    {row.where}
                  </TableCell>
                  <TableCell className="px-4 py-1.5" />
                </TableRow>
              ))}
              <TableRow className="border-0">
                <TableCell
                  colSpan={3}
                  className="text-muted-foreground max-w-[70ch] px-4 pt-2 pb-5 text-sm text-pretty"
                >
                  {dict.pendingNote}
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </div>
    </section>
  );
}
