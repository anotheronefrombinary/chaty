/**
 * /platform chrome + the god-mode gate (SPEC §15.4).
 *
 * SECURITY: requirePlatformAdminPage() runs first — a non-admin (or logged-out)
 * request calls notFound(), so the whole route group renders the ordinary 404
 * with none of this chrome. Every child page re-gates defensively, and every
 * /api/platform/* route gates independently; this layout is the first line, not
 * the only one.
 *
 * The persistent impersonation banner (§14.5) is resolved here from the signed
 * cookie + the live session and re-validated against the open audit row, so it
 * shows on EVERY platform page while a session is live.
 */
import type { Route } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import {
  Activity,
  ExternalLink,
  Inbox,
  LayoutDashboard,
  ShieldCheck,
  Users,
} from "lucide-react";
import { isPlatformPaused } from "@chaty/db";
import { ThemeToggle } from "@/components/theme-toggle";
import { requirePlatformAdminPage } from "@/lib/platform/guard";
import {
  getActiveImpersonation,
  IMPERSONATION_COOKIE,
} from "@/lib/platform/impersonation";
import { isLangfuseConfigured, langfuseTracesUrl } from "@/lib/platform/langfuse";
import { ImpersonationBanner } from "./_components/impersonation-banner";
import { KillSwitch } from "./_components/kill-switch";

const NAV: { href: Route; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { href: "/platform" as Route, label: "Tenants", icon: Users },
  { href: "/platform/anomalies" as Route, label: "Anomalies", icon: Activity },
  { href: "/platform/dead-letters" as Route, label: "Dead letters", icon: Inbox },
  { href: "/platform/admins" as Route, label: "Admins", icon: ShieldCheck },
];

export default async function PlatformLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const ctx = await requirePlatformAdminPage();

  const cookieStore = await cookies();
  const [active, paused] = await Promise.all([
    getActiveImpersonation(
      ctx.adminUserId,
      cookieStore.get(IMPERSONATION_COOKIE)?.value,
    ),
    isPlatformPaused(),
  ]);

  const langfuse = isLangfuseConfigured() ? langfuseTracesUrl() : null;

  return (
    <div className="min-h-screen bg-background text-foreground">
      {active ? (
        <ImpersonationBanner tenantName={active.tenantName} tenantId={active.tenantId} />
      ) : null}

      <header className="border-b border-border">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
          <Link href={"/platform" as Route} className="flex items-center gap-2 font-semibold">
            <ShieldCheck className="size-5 text-primary" />
            chaty · platform
          </Link>
          <nav className="flex flex-wrap items-center gap-1">
            {NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <item.icon className="size-4" />
                {item.label}
              </Link>
            ))}
            {langfuse ? (
              <a
                href={langfuse}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              >
                <ExternalLink className="size-4" />
                Langfuse
              </a>
            ) : null}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <Link
              href={"/overview" as Route}
              className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <LayoutDashboard className="size-4" />
              Dashboard
            </Link>
            <KillSwitch paused={paused} />
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6">{children}</main>
    </div>
  );
}
