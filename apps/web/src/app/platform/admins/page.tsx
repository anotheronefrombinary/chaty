/**
 * /platform/admins — the platform-admin allowlist (SPEC §15.4 identity) plus the
 * impersonation audit log (§14.5). The first admin is seeded by SQL
 * (chicken-and-egg — lib/platform/README.md); this page grants/revokes the rest.
 */
import { ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { requirePlatformAdminPage } from "@/lib/platform/guard";
import { listPlatformAdmins } from "@/lib/platform/admins";
import { listImpersonationAudit } from "@/lib/platform/impersonation";
import { formatRelativeTime } from "@/lib/format";
import { AdminManager } from "../_components/admin-manager";

export const dynamic = "force-dynamic";

export default async function AdminsPage() {
  const ctx = await requirePlatformAdminPage();
  const [admins, audit] = await Promise.all([
    listPlatformAdmins(),
    listImpersonationAudit(50),
  ]);

  return (
    <div className="space-y-8">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <ShieldCheck className="size-6 text-primary" /> Platform admins
        </h1>
        <p className="text-sm text-muted-foreground">
          Membership here is the god-mode gate. The last admin cannot be revoked.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Allowlist</CardTitle>
        </CardHeader>
        <CardContent>
          <AdminManager admins={admins} currentUserId={ctx.adminUserId} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Impersonation audit</CardTitle>
        </CardHeader>
        <CardContent>
          {audit.length === 0 ? (
            <p className="text-sm text-muted-foreground">No impersonations recorded yet.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Tenant</TableHead>
                  <TableHead>Admin</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>Started</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {audit.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="text-sm">
                      {e.tenantName ?? e.tenantId.slice(0, 8)}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {e.adminUserId}
                    </TableCell>
                    <TableCell className="max-w-xs">
                      <span className="line-clamp-1 text-sm text-muted-foreground">
                        {e.reason ?? "—"}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatRelativeTime(e.startedAt)}
                    </TableCell>
                    <TableCell>
                      {e.endedAt ? (
                        <Badge variant="secondary">ended</Badge>
                      ) : (
                        <Badge variant="warning">live</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
