import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { Dictionary } from "@/lib/marketing/i18n";
import type { PublicCreditPack } from "@/lib/marketing/pricing-source";

/**
 * `/pricing` band 3 — top-up credit packs (DARK).
 *
 * TOPOLOGY — a narrow table set against the band's left half with the prose
 * running beside it, so the page's second table does not repeat the full-width
 * spec-sheet shape of the comparison above it.
 *
 * The packs are projected from `CREDIT_PACKS` (the config the checkout route
 * re-derives every amount from), and the per-reply column is computed from
 * price ÷ credits rather than typed by hand — it is the number that makes the
 * volume discount visible, and it is exactly the kind of figure that rots when
 * a price changes and a marketing page does not. `.tnum` throughout: this is
 * money, and the columns have to line up (DESIGN.md §3).
 */
export function CreditPacks({
  packs,
  dict,
}: {
  packs: readonly PublicCreditPack[];
  dict: Dictionary["pricing"]["packs"];
}) {
  return (
    <section
      aria-labelledby="packs-heading"
      className="dark bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="grid gap-10 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-7">
            <h2
              id="packs-heading"
              className="max-w-[20ch] text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
            >
              {dict.heading}
            </h2>

            <div className="border-border mt-10 rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col" className="px-4">
                      {dict.columns.pack}
                    </TableHead>
                    <TableHead scope="col" className="px-4 text-right">
                      {dict.columns.credits}
                    </TableHead>
                    <TableHead scope="col" className="px-4 text-right">
                      {dict.columns.price}
                    </TableHead>
                    <TableHead scope="col" className="px-4 text-right">
                      {dict.columns.perReply}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {packs.map((pack) => (
                    <TableRow key={pack.id}>
                      <TableCell className="px-4 py-3 text-[0.95rem]">
                        {pack.label}
                      </TableCell>
                      <TableCell className="tnum px-4 py-3 text-right text-[0.95rem]">
                        {pack.credits.toLocaleString("en-US")}
                      </TableCell>
                      <TableCell className="tnum px-4 py-3 text-right text-[0.95rem] font-medium">
                        {pack.price}
                      </TableCell>
                      <TableCell className="tnum text-muted-foreground px-4 py-3 text-right text-[0.95rem]">
                        {pack.perReply}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>

          <div className="lg:col-span-4 lg:col-start-9 lg:self-end">
            <p className="text-muted-foreground max-w-[46ch] text-lg text-pretty">
              {dict.lede}
            </p>
            <p className="text-muted-foreground mt-6 max-w-[46ch] text-sm text-pretty">
              {dict.note}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
