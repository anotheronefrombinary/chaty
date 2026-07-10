/**
 * /platform — the tenants table (SPEC §15.4): name, plan/credits, 30-day usage,
 * estimated margin (credit revenue − true cost_usd), and the 14-day-slope churn
 * flag. Cross-tenant analytics on the ops pool; gated by requirePlatformAdminPage.
 */
import type { Route } from "next";
import Link from "next/link";
import { AlertTriangle, TrendingDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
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

export const dynamic = "force-dynamic";

export default async function PlatformTenantsPage() {
  await requirePlatformAdminPage();
  const tenants = await listTenantMetrics();

  const totalMargin = tenants.reduce((s, t) => s + t.marginUsd, 0);
  const totalCost = tenants.reduce((s, t) => s + t.costUsd, 0);
  const churning = tenants.filter((t) => t.churnRisk).length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Tenants</h1>
          <p className="text-sm text-muted-foreground">
            {num(tenants.length)} tenants · est. margin {usd(totalMargin)} · lifetime cost{" "}
            {usdPrecise(totalCost)}
            {churning > 0 ? ` · ${churning} churn-flagged` : ""}
          </p>
        </div>
      </div>

      {tenants.length === 0 ? (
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
              {tenants.map((t) => (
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
                    <div className="text-sm">{t.plan ?? "—"}</div>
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
