"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CreditCard, Gift } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

/**
 * The PRIVILEGED pilot plan controls on the tenant detail page (SPEC §11.5 /
 * §15.4): manually set a tenant's plan (writes plan_events + grants the new
 * plan's allowance) and grant this period's allowance on demand. Both hit
 * platform-admin-gated routes; the server is the only authority (nothing here
 * is trusted). A same-plan re-set is refused client-side to avoid re-granting
 * the monthly allowance by accident — an intentional re-grant uses the button.
 */
export interface PlanOption {
  id: string;
  label: string;
  priceCents: number;
  currency: string;
  monthlyCreditAllowance: number;
}

export function PlanManager({
  tenantId,
  currentPlan,
  plans,
}: {
  tenantId: string;
  currentPlan: string;
  plans: PlanOption[];
}) {
  const router = useRouter();
  const [planId, setPlanId] = React.useState(currentPlan);
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState<"set" | "grant" | null>(null);

  const selected = plans.find((p) => p.id === planId);
  const unchanged = planId === currentPlan;

  async function setPlan(e: React.FormEvent) {
    e.preventDefault();
    if (unchanged) {
      toast.info("Pick a different plan to change it (use Grant allowance to re-credit).");
      return;
    }
    setBusy("set");
    try {
      const res = await fetch("/api/platform/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenantId,
          planId,
          reason: reason.trim() || undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        toPlan?: string;
        allowance?: { granted?: boolean; credits?: number } | null;
      };
      if (!res.ok) throw new Error(body.message ?? "plan change failed");
      const grantedMsg =
        body.allowance?.granted && body.allowance.credits
          ? ` · +${body.allowance.credits} credits`
          : "";
      toast.success(`Plan set to ${body.toPlan ?? planId}${grantedMsg}.`);
      setReason("");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not change plan.");
    } finally {
      setBusy(null);
    }
  }

  async function grantAllowance() {
    setBusy("grant");
    try {
      const res = await fetch("/api/platform/plan/allowance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        granted?: boolean;
        credits?: number;
        reason?: string;
      };
      if (!res.ok) throw new Error(body.message ?? "grant failed");
      if (body.granted) {
        toast.success(`Granted ${body.credits ?? 0} credits for this period.`);
      } else {
        toast.info(`No credits granted (${body.reason ?? "already granted"}).`);
      }
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not grant allowance.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <form onSubmit={setPlan} className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="plan-select">Plan</Label>
          <Select
            id="plan-select"
            value={planId}
            onChange={(e) => setPlanId(e.target.value)}
            disabled={busy !== null}
            className="max-w-xs"
          >
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
                {p.id === currentPlan ? " (current)" : ""} · {p.monthlyCreditAllowance}/mo credits
              </option>
            ))}
          </Select>
          {selected ? (
            <p className="text-xs text-muted-foreground">
              {selected.priceCents === 0
                ? "Free"
                : `${(selected.priceCents / 100).toFixed(2)} ${selected.currency.toUpperCase()}/mo`}{" "}
              · {selected.monthlyCreditAllowance} credit allowance / month
            </p>
          ) : null}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="plan-reason">Reason (audited)</Label>
          <Textarea
            id="plan-reason"
            placeholder="e.g. pilot onboarding — invoiced offline"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            disabled={busy !== null}
            rows={2}
            className="max-w-md"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={busy !== null || unchanged}>
            <CreditCard className="size-4" />
            {busy === "set" ? "Setting…" : "Set plan"}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={grantAllowance}
            disabled={busy !== null}
          >
            <Gift className="size-4" />
            {busy === "grant" ? "Granting…" : "Grant allowance now"}
          </Button>
        </div>
      </form>

      <p className="text-xs text-muted-foreground">
        Manual plan sets carry no charge (no gateway yet) — they move the plan,
        record a plan-change audit row, and grant the new plan&apos;s monthly credit
        allowance. Owner-initiated paid upgrades will route through the
        merchant-of-record when it lands.
      </p>
    </div>
  );
}
