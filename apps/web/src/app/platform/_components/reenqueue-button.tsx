"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/**
 * Re-drive one dead-lettered job back onto its original queue (SPEC §14.5).
 * Disabled when there is no known source queue to route it to.
 */
export function ReenqueueButton({
  jobId,
  disabled,
}: {
  jobId: string;
  disabled?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);

  async function reenqueue() {
    setBusy(true);
    try {
      const res = await fetch(`/api/platform/dead-letters/${jobId}/reenqueue`, {
        method: "POST",
      });
      const body = (await res.json().catch(() => ({}))) as {
        queue?: string;
        message?: string;
      };
      if (!res.ok) throw new Error(body.message ?? "re-enqueue failed");
      toast.success(`Re-enqueued to ${body.queue ?? "its queue"}.`);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not re-enqueue.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button size="sm" variant="outline" onClick={reenqueue} disabled={busy || disabled}>
      <RotateCw className="size-4" />
      {busy ? "…" : "Re-enqueue"}
    </Button>
  );
}
