import { RefreshCcw } from "lucide-react";

import { SOURCE_LABELS } from "@/lib/products";

/** §7: shown on products whose source is a sync platform. Flat warning tint. */
export function SyncedBanner({ source }: { source: string }) {
  if (source === "manual") return null;
  const platform = SOURCE_LABELS[source] ?? source;
  return (
    <div
      role="note"
      className="flex items-center gap-2.5 rounded-xl border border-border bg-warning/10 px-4 py-3 text-sm"
    >
      <RefreshCcw className="size-4 shrink-0 text-warning-foreground" aria-hidden />
      <p>
        <span className="font-medium">Managed by {platform}</span> — the next
        sync may overwrite manual edits.
      </p>
    </div>
  );
}
