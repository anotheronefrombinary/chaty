"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Power } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/**
 * The §17.3 platform-wide kill switch (SPEC §15.4 global config). Distinct from
 * per-tenant pause: this halts EVERY tenant's agent. Guard-railed with a confirm
 * on the way ON.
 */
export function KillSwitch({ paused }: { paused: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);

  async function toggle() {
    const next = !paused;
    if (next && !window.confirm("Pause EVERY tenant's agent platform-wide?")) return;
    setBusy(true);
    try {
      const res = await fetch("/api/platform/kill-switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: next }),
      });
      if (!res.ok) throw new Error("toggle failed");
      toast.success(next ? "Platform paused." : "Platform resumed.");
      router.refresh();
    } catch {
      toast.error("Could not toggle the kill switch.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      <Badge variant={paused ? "destructive" : "success"}>
        {paused ? "PAUSED" : "Live"}
      </Badge>
      <Button
        size="sm"
        variant={paused ? "default" : "destructive"}
        onClick={toggle}
        disabled={busy}
      >
        <Power className="size-4" />
        {busy ? "…" : paused ? "Resume all" : "Pause all"}
      </Button>
    </div>
  );
}
