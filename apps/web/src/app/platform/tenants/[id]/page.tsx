/**
 * /platform/tenants/:id — tenant detail (SPEC §15.4): usage + margin metrics,
 * the AUDITED Impersonate button, and — ONLY while an impersonation bound to
 * this exact tenant is live — the deep (PII) inspection: recent real
 * conversations with customer contact. That gate is what makes reading a
 * tenant's private data cost an audit record ("never a silent god-session").
 */
import type { Route } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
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
import {
  getActiveImpersonation,
  IMPERSONATION_COOKIE,
} from "@/lib/platform/impersonation";
import { getTenantInspection, getTenantMetrics } from "@/lib/platform/metrics";
import { isLangfuseConfigured, langfuseTracesUrl } from "@/lib/platform/langfuse";
import { num, usd, usdPrecise } from "@/lib/platform/format";
import { formatRelativeTime } from "@/lib/format";
import { ImpersonateButton } from "../../_components/impersonate-button";

export const dynamic = "force-dynamic";

interface PageProps {
  params: Promise<{ id: string }>;
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "bad" | "good" }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
        <div
          className={
            "mt-1 text-xl font-semibold tabular-nums " +
            (tone === "bad" ? "text-destructive" : tone === "good" ? "text-success" : "")
          }
        >
          {value}
        </div>
      </CardContent>
    </Card>
  );
}

export default async function TenantDetailPage({ params }: PageProps) {
  const ctx = await requirePlatformAdminPage();
  const { id } = await params;

  const tenant = await getTenantMetrics(id);
  if (!tenant) notFound();

  const cookieStore = await cookies();
  const active = await getActiveImpersonation(
    ctx.adminUserId,
    cookieStore.get(IMPERSONATION_COOKIE)?.value,
  );
  const impersonatingThis = active?.tenantId === id;

  const inspection = impersonatingThis ? await getTenantInspection(id) : null;
  const langfuse = isLangfuseConfigured() ? langfuseTracesUrl({ tenantId: id }) : null;

  return (
    <div className="space-y-6">
      <Link
        href={"/platform" as Route}
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" /> All tenants
      </Link>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            {tenant.name}
            {tenant.agentPaused ? <Badge variant="warning">paused</Badge> : null}
            {tenant.churnRisk ? <Badge variant="destructive">churn risk</Badge> : null}
          </h1>
          <p className="font-mono text-xs text-muted-foreground">
            {tenant.slug} · {tenant.id}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {langfuse ? (
            <a
              href={langfuse}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-input px-3 py-2 text-sm hover:bg-accent"
            >
              <ExternalLink className="size-4" /> Langfuse
            </a>
          ) : null}
          <ImpersonateButton tenantId={id} active={impersonatingThis} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Credits" value={num(tenant.creditBalance)} />
        <Stat label="Purchased" value={num(tenant.creditsPurchased)} />
        <Stat label="Replies 30d" value={num(tenant.replies30d)} />
        <Stat label="Cost 30d" value={usdPrecise(tenant.costUsd30d)} />
        <Stat label="Cost lifetime" value={usdPrecise(tenant.costUsd)} />
        <Stat
          label="Est. margin"
          value={usd(tenant.marginUsd)}
          tone={tenant.marginUsd < 0 ? "bad" : "good"}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Deep inspection (PII)</CardTitle>
        </CardHeader>
        <CardContent>
          {!impersonatingThis ? (
            <p className="text-sm text-muted-foreground">
              Reading this tenant&apos;s conversations and customer contact requires an{" "}
              <strong>audited impersonation</strong> bound to this tenant. Click{" "}
              <em>Impersonate</em> above (you&apos;ll be asked for a reason, recorded in the
              audit log) to unlock it.
            </p>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-4 text-sm text-muted-foreground">
                <span>{num(inspection!.productCount)} products</span>
                <span>{num(inspection!.documentCount)} documents</span>
                <span>{num(inspection!.businessFactsCount)} business facts</span>
              </div>
              {inspection!.recentConversations.length === 0 ? (
                <p className="text-sm text-muted-foreground">No customer conversations yet.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Customer</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Last message</TableHead>
                      <TableHead className="text-right">When</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {inspection!.recentConversations.map((c) => (
                      <TableRow key={c.id}>
                        <TableCell>
                          <div className="text-sm">{c.customerName ?? "Anonymous"}</div>
                          {c.customerEmail ? (
                            <div className="text-xs text-muted-foreground">{c.customerEmail}</div>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <Badge variant="secondary">{c.status}</Badge>
                        </TableCell>
                        <TableCell className="max-w-md">
                          <span className="line-clamp-2 text-sm text-muted-foreground">
                            {c.lastMessagePreview ?? "—"}
                          </span>
                        </TableCell>
                        <TableCell className="text-right text-xs text-muted-foreground">
                          {formatRelativeTime(c.lastMessageAt ?? c.createdAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
