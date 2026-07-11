/**
 * /platform — the tenants table (SPEC §15.4): name, plan/credits, 30-day usage,
 * estimated margin (credit revenue − true cost_usd), and the 14-day-slope churn
 * flag. Cross-tenant analytics on the ops pool; gated by requirePlatformAdminPage.
 */
import type { Route } from "next";
import Link from "next/link";
import { AlertTriangle, Clock, TrendingDown } from "lucide-react";
import type { PlanId } from "@chaty/core";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { requirePlatformAdminPage } from "@/lib/platform/guard";
import { listTenantMetrics } from "@/lib/platform/metrics";
import { num, usd, usdPrecise } from "@/lib/platform/format";
import { listTenantPlanStates, rollupByPlan } from "./_lib/plans";

export const dynamic = "force-dynamic";

const TRIAL_PLAN: PlanId = "trial";

export default async function PlatformTenantsPage() {
  await requirePlatformAdminPage();
  const [tenants, planStates] = await Promise.all([
    listTenantMetrics(),
    listTenantPlanStates(),
  ]);

  // Merge the real plan column (phase 4) onto each usage/margin row.
  const rows = tenants.map((t) => {
    const p = planStates.get(t.id);
    return {
      ...t,
      planId: p?.plan ?? TRIAL_PLAN,
      trialEnding: p?.trialEnding ?? false,
      trialExpired: p?.trialExpired ?? false,
    };
  });

  const totalMargin = rows.reduce((s, t) => s + t.marginUsd, 0);
  const totalCost = rows.reduce((s, t) => s + t.costUsd, 0);
  const churning = rows.filter((t) => t.churnRisk).length;
  const trialEndingCount = rows.filter((t) => t.trialEnding || t.trialExpired).length;
  const byPlan = rollupByPlan(rows.map((t) => ({ plan: t.planId, marginUsd: t.marginUsd })));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Tenants</h1>
          <p className="text-sm text-muted-foreground">
            {num(rows.length)} tenants · est. margin {usd(totalMargin)} · lifetime cost{" "}
            {usdPrecise(totalCost)}
            {churning > 0 ? ` · ${churning} churn-flagged` : ""}
            {trialEndingCount > 0 ? ` · ${trialEndingCount} trial ending` : ""}
          </p>
        </div>
      </div>

      {rows.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {byPlan.map((p) => (
            <Card key={p.plan}>
              <CardContent className="p-4">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">{p.label}</span>
                  <Badge variant="secondary">{num(p.tenants)}</Badge>
                </div>
                <div
                  className={
                    "mt-1 text-lg font-semibold tabular-nums " +
                    (p.marginUsd < 0 ? "text-destructive" : "text-success")
                  }
                >
                  {usd(p.marginUsd)}
                </div>
                <div className="text-xs text-muted-foreground">est. margin</div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
          No tenants yet.
        </p>
      ) : (
        <div className="rounded-xl border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Tenant</TableHead>
                <TableHead>Plan / credits</TableHead>
                <TableHead className="text-right">Replies 30d</TableHead>
                <TableHead className="text-right">Cost 30d</TableHead>
                <TableHead className="text-right">Est. margin</TableHead>
                <TableHead>Flags</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>
                    <Link
                      href={`/platform/tenants/${t.id}` as Route}
                      className="font-medium hover:underline"
                    >
                      {t.name}
                    </Link>
                    <div className="font-mono text-xs text-muted-foreground">{t.slug}</div>
                  </TableCell>
                  <TableCell>
                    <div className="text-sm capitalize">{t.planId}</div>
                    <div className="text-xs text-muted-foreground">
                      {num(t.creditBalance)} left · {num(t.creditsPurchased)} bought
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{num(t.replies30d)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {usdPrecise(t.costUsd30d)}
                  </TableCell>
                  <TableCell
                    className={
                      "text-right tabular-nums " +
                      (t.marginUsd < 0 ? "text-destructive" : "text-success")
                    }
                  >
                    {usd(t.marginUsd)}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      {t.agentPaused ? <Badge variant="warning">paused</Badge> : null}
                      {t.churnRisk ? (
                        <Badge variant="destructive">
                          <TrendingDown className="size-3" /> churn
                        </Badge>
                      ) : null}
                      {t.trialExpired ? (
                        <Badge variant="destructive">
                          <Clock className="size-3" /> trial expired
                        </Badge>
                      ) : t.trialEnding ? (
                        <Badge variant="warning">
                          <Clock className="size-3" /> trial ending
                        </Badge>
                      ) : null}
                      {t.marginUsd < 0 ? (
                        <Badge variant="warning">
                          <AlertTriangle className="size-3" /> negative
                        </Badge>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <p className="text-xs text-muted-foreground">
        Margin is an estimate: purchased credits valued at the retail rate minus true
        reply cost (messages.cost_usd, nightly-reconciled against LiteLLM spend). Not an
        invoice.
      </p>
    </div>
  );
}
