import { Badge } from "@/components/ui/badge";
import { Button, buttonLinkFocus } from "@/components/ui/button";
import { CannedTranscript } from "@/components/marketing/demo/canned-transcript";
import { EvidenceRail } from "@/components/marketing/demo/evidence-rail";
import type { Dictionary } from "@/lib/marketing/i18n";
import { DEMO_SCRIPT, stageDelays } from "@/lib/marketing/demo-script";
import { widgetIframeUrl } from "@/lib/widget/embed";
import { cn } from "@/lib/utils";

/**
 * The hero console — the frame the scripted transcript and its evidence rail
 * live in. SERVER component: no state, no effects, no client bundle.
 *
 * Flat by contract (DESIGN.md §4): a 1px border plus a surface-tone step is the
 * entire elevation story — this tree emits no box-shadow utility at all.
 *
 * LIVE DEMO (deferred): "Try it live" swaps a same-origin `<iframe>` into this
 * exact box — never `embed.js`, whose fixed launcher carries a box-shadow that
 * is right on a merchant's site and a §4 violation on ours. Until that lands
 * (and it needs Turnstile + a seeded demo tenant first), the control opens the
 * widget app directly, and when `DEMO_WIDGET_PUBLIC_KEY` is unset — as it is
 * today — it does not render at all. A dead "Try it live" button is worse than
 * no button.
 */
export function DemoConsole({
  dict,
  className,
}: {
  dict: Dictionary["home"]["demo"];
  className?: string;
}) {
  const script = DEMO_SCRIPT;
  const delays = stageDelays(script);
  const liveKey = process.env.DEMO_WIDGET_PUBLIC_KEY?.trim();

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex items-center gap-3 border-b border-border px-4 py-3">
          <span className="text-sm font-medium text-card-foreground">
            {dict.storeName}
          </span>
          <Badge variant="outline" className="text-[11px]">
            {dict.scripted}
          </Badge>
        </div>

        <div className="grid lg:grid-cols-5">
          <div className="lg:col-span-3">
            <CannedTranscript script={script} delays={delays} dict={dict} />
          </div>
          <div className="border-t border-border bg-background/40 lg:col-span-2 lg:border-t-0 lg:border-l">
            <EvidenceRail script={script} delays={delays} dict={dict} />
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[54ch] text-xs/5 text-muted-foreground">
          {dict.footnote}
        </p>
        {liveKey ? (
          <a
            href={widgetIframeUrl(liveKey)}
            target="_blank"
            rel="noreferrer noopener"
            className={cn("inline-block", buttonLinkFocus)}
          >
            <Button variant="outline" size="sm">
              {/* The single sanctioned use of the signature pulse (DESIGN.md
                  §5): it marks a genuinely live agent, nothing else. */}
              <span
                aria-hidden
                className="chaty-pulse size-1.5 shrink-0 rounded-full bg-brand"
              />
              {dict.tryLive}
            </Button>
          </a>
        ) : null}
      </div>
    </div>
  );
}
