"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/**
 * Persistent banner shown WHENEVER an impersonation is live (SPEC §14.5 — "a
 * persistent banner while impersonating"). It is the "never silent" guarantee:
 * the operator always sees whose data they are looking at, with a one-click Stop.
 */
export function ImpersonationBanner({
  tenantName,
  tenantId,
}: {
  tenantName: string;
  tenantId: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);

  async function stop() {
    setBusy(true);
    try {
      const res = await fetch("/api/platform/impersonation/stop", { method: "POST" });
      if (!res.ok) throw new Error("stop failed");
      toast.success("Impersonation ended.");
      router.refresh();
    } catch {
      toast.error("Could not end impersonation.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sticky top-0 z-50 flex items-center justify-between gap-3 border-b border-warning/40 bg-warning/20 px-4 py-2 text-sm text-warning-foreground">
      <div className="flex items-center gap-2">
        <ShieldAlert className="size-4 shrink-0" />
        <span>
          Impersonating <strong>{tenantName}</strong>{" "}
          <span className="font-mono text-xs opacity-70">({tenantId.slice(0, 8)})</span> — audited.
        </span>
      </div>
      <Button size="sm" variant="outline" onClick={stop} disabled={busy}>
        {busy ? "Stopping…" : "Stop"}
      </Button>
    </div>
  );
}
