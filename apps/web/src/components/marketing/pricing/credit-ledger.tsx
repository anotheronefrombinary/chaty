import type { Dictionary } from "@/lib/marketing/i18n";
import {
  CREDIT_LEDGER,
  type CreditCost,
} from "@/lib/marketing/pricing-source";

/**
 * `/pricing` band 4 — what a credit is (LIGHT).
 *
 * TOPOLOGY — a left-set definition list on hairlines, capped at a readable
 * measure, with the right half of the grid deliberately empty. Deliberately NOT
 * a third table: after the comparison grid and the pack table the page needs a
 * change of register, and this is a plain-spoken list of what is billed and what
 * is not.
 *
 * PRODUCT TRUTH — each row's cost comes from `CREDIT_LEDGER`, which is
 * documented line by line against the code path that writes (or does not write)
 * the ledger row: one credit per AI reply, nothing for the Playground, nothing
 * for a human takeover, an automatic refund for a reply that never landed, and
 * nothing for the out-of-credits contact form.
 *
 * Accent budget: no button, no badge, no brand fill — the numerals carry it, in
 * `.tnum`.
 */
export function CreditLedger({
  dict,
}: {
  dict: Dictionary["pricing"]["ledger"];
}) {
  return (
    <section
      aria-labelledby="ledger-heading"
      className="bg-background text-foreground border-border border-t"
    >
      <div className="mx-auto w-full max-w-6xl px-6 py-20 sm:px-8 sm:py-24">
        <div className="lg:grid lg:grid-cols-12">
          <div className="lg:col-span-8">
            <h2
              id="ledger-heading"
              className="max-w-[22ch] text-3xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-4xl"
            >
              {dict.heading}
            </h2>
            <p className="text-muted-foreground mt-6 max-w-[64ch] text-lg text-pretty">
              {dict.lede}
            </p>

            <dl className="border-border mt-10 max-w-[68ch] border-t">
              <div className="text-muted-foreground border-border flex items-baseline justify-between gap-6 border-b py-2 text-xs font-medium tracking-wide uppercase">
                <dt>{dict.columns.action}</dt>
                <dd>{dict.columns.cost}</dd>
              </div>
              {CREDIT_LEDGER.map((row) => (
                <div
                  key={row.key}
                  className="border-border flex items-baseline justify-between gap-6 border-b py-4"
                >
                  <dt className="text-[0.95rem] text-pretty">
                    {dict.rows[row.key]}
                  </dt>
                  <dd className="shrink-0 text-right text-sm font-medium whitespace-nowrap">
                    <Cost cost={row.cost} dict={dict} />
                  </dd>
                </div>
              ))}
            </dl>

            <p className="text-muted-foreground mt-6 max-w-[64ch] text-sm text-pretty">
              {dict.note}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

function Cost({
  cost,
  dict,
}: {
  cost: CreditCost;
  dict: Dictionary["pricing"]["ledger"];
}) {
  if (cost.kind === "free") return <>{dict.free}</>;
  if (cost.kind === "refunded") {
    return (
      <>
        {dict.free}
        <span className="text-muted-foreground font-normal">
          {" "}
          — {dict.refunded}
        </span>
      </>
    );
  }
  return (
    <>
      <span className="tnum">{cost.value}</span>{" "}
      {cost.value === 1 ? dict.creditUnit : dict.creditUnitPlural}
    </>
  );
}
