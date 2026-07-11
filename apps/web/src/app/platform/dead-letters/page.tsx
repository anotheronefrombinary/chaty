/**
 * /platform/dead-letters — the pg-boss dead-letter queue view (SPEC §14.5 /
 * §15.4): exhausted jobs from every queue, each with a Re-enqueue action that
 * routes the payload back to its original queue (source_name). Read via the
 * admin pool (pgboss schema is chaty_admin-owned infra; documented in
 * lib/platform/dead-letters.ts).
 */
import { Inbox } from "lucide-react";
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
import { listDeadLetters } from "@/lib/platform/dead-letters";
import { formatRelativeTime } from "@/lib/format";
import { ReenqueueButton } from "../_components/reenqueue-button";

export const dynamic = "force-dynamic";

export default async function DeadLettersPage() {
  await requirePlatformAdminPage();
  const { workerInitialized, jobs } = await listDeadLetters();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Inbox className="size-6 text-primary" /> Dead-letter queue
        </h1>
        <p className="text-sm text-muted-foreground">
          Jobs that exhausted their retries (§14.5). Re-enqueue routes the payload back to
          its original queue — safe to repeat (handlers are idempotent).
        </p>
      </div>

      {!workerInitialized ? (
        <p className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
          The worker&apos;s pg-boss schema isn&apos;t initialized on this database yet —
          nothing to show.
        </p>
      ) : jobs.length === 0 ? (
        <p className="rounded-lg border border-border p-8 text-center text-sm text-muted-foreground">
          No dead-lettered jobs. 🎉
        </p>
      ) : (
        <div className="rounded-xl border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Origin queue</TableHead>
                <TableHead>Failure reason</TableHead>
                <TableHead>Payload</TableHead>
                <TableHead className="text-right">Failed at</TableHead>
                <TableHead>State</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {jobs.map((j) => (
                <TableRow key={j.id}>
                  <TableCell>
                    <Badge variant="secondary">{j.sourceQueue ?? "unknown"}</Badge>
                  </TableCell>
                  <TableCell className="max-w-xs">
                    {j.failureReason ? (
                      <div className="min-w-0">
                        {j.failureReason.name ? (
                          <div className="text-xs font-medium text-destructive">
                            {j.failureReason.name}
                          </div>
                        ) : null}
                        <div
                          className="line-clamp-3 text-xs text-muted-foreground"
                          title={j.failureReason.message}
                        >
                          {j.failureReason.message}
                        </div>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="max-w-md">
                    <pre className="overflow-x-auto rounded bg-muted/50 p-2 text-xs">
                      {JSON.stringify(j.data)}
                    </pre>
                  </TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">
                    {formatRelativeTime(j.createdOn)}
                  </TableCell>
                  <TableCell>
                    {j.reenqueuedAt ? (
                      <Badge variant="success">re-enqueued</Badge>
                    ) : (
                      <Badge variant="outline">{j.state}</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <ReenqueueButton jobId={j.id} disabled={!j.sourceQueue} />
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
