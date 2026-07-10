"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Eye } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/**
 * The AUDITED Impersonate control (SPEC §15.4). Prompts for a reason (written
 * into the admin_impersonations audit row) before opening the tenant-scoped
 * session. When already impersonating this tenant, offers Stop instead.
 */
export function ImpersonateButton({
  tenantId,
  active,
}: {
  tenantId: string;
  active: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);

  async function start() {
    const reason = window.prompt(
      "Reason for impersonating this tenant (recorded in the audit log):",
      "",
    );
    // Cancel → null. Empty string is allowed (reason is optional).
    if (reason === null) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/platform/tenants/${tenantId}/impersonate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason || undefined }),
      });
      if (!res.ok) throw new Error("impersonate failed");
      toast.success("Impersonation started (audited).");
      router.refresh();
    } catch {
      toast.error("Could not start impersonation.");
    } finally {
      setBusy(false);
    }
  }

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

  if (active) {
    return (
      <Button variant="outline" onClick={stop} disabled={busy}>
        {busy ? "…" : "Stop impersonating"}
      </Button>
    );
  }
  return (
    <Button onClick={start} disabled={busy}>
      <Eye className="size-4" />
      {busy ? "…" : "Impersonate"}
    </Button>
  );
}
