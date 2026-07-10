/**
 * /platform/anomalies — the §14.7 anomaly feed: tenants whose most-recent-day
 * cost exceeds 5× their trailing-30-day mean daily cost ("catch abuse or a
 * runaway loop before the LiteLLM budget cap does"). Cross-tenant → ops pool.
 */
import type { Route } from "next";
import Link from "next/link";
import { Activity } from "lucide-react";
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
import { ANOMALY_MULTIPLIER, listAnomalies } from "@/lib/platform/metrics";
import { usdPrecise } from "@/lib/platform/format";

export const dynamic = "force-dynamic";

export default async function AnomaliesPage() {
  await requirePlatformAdminPage();
  const anomalies = await listAnomalies();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Activity className="size-6 text-primary" /> Anomaly feed
        </h1>
        <p className="text-sm text-muted-foreground">
          Today&apos;s cost &gt; {ANOMALY_MULTIPLIER}× the trailing-30-day mean (§14.7).
        </p>
      </div>

      {anomalies.length === 0 ? (
        <p className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
          No cost anomalies right now.
        </p>
      ) : (
        <div className="rounded-xl border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Tenant</TableHead>
                <TableHead className="text-right">Today</TableHead>
                <TableHead className="text-right">30d mean/day</TableHead>
                <TableHead className="text-right">Ratio</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {anomalies.map((a) => (
                <TableRow key={a.tenantId}>
                  <TableCell>
                    <Link
                      href={`/platform/tenants/${a.tenantId}` as Route}
                      className="font-medium hover:underline"
                    >
                      {a.tenantName}
                    </Link>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {usdPrecise(a.todayCostUsd)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums text-muted-foreground">
                    {usdPrecise(a.trailingMeanUsd)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Badge variant="destructive">{a.ratio.toFixed(1)}×</Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
