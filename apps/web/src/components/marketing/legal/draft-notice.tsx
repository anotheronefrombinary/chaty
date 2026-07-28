import { Badge } from "@/components/ui/badge";
import type { Dictionary } from "@/lib/marketing/i18n";

/**
 * The publish-state notice. `docs/legal/README.md` forbids publishing or
 * relying on these documents before counsel has reviewed them and completed
 * every placeholder — so the site says exactly that, rather than serving a
 * draft contract as if it were in force.
 *
 * Flat by DESIGN.md §4: a 1px border and a surface-tone step, no shadow. The
 * `warning` badge is a semantic signal, not a second accent.
 */
export function DraftNotice({
  dict,
  className,
}: {
  dict: Dictionary["legal"];
  className?: string;
}) {
  return (
    <aside
      aria-labelledby="legal-draft-heading"
      className={`border-border bg-muted/40 rounded-[var(--radius)] border p-6 ${className ?? ""}`}
    >
      <Badge variant="warning">{dict.draftBadge}</Badge>
      <h2
        id="legal-draft-heading"
        className="mt-4 text-base font-semibold tracking-[-0.01em]"
      >
        {dict.draftHeading}
      </h2>
      <p className="text-muted-foreground mt-3 max-w-[68ch] text-sm text-pretty">
        {dict.draftBody}
      </p>
      <p className="text-muted-foreground mt-3 max-w-[68ch] text-sm text-pretty">
        {dict.placeholderNote}
      </p>
    </aside>
  );
}
