"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { Route } from "next";
import {
  BookOpen,
  Bot,
  CreditCard,
  FlaskConical,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquareText,
  MessagesSquare,
  Package,
  Plug,
  Settings,
  ShieldCheck,
  ShoppingCart,
} from "lucide-react";

import { useQuery } from "@tanstack/react-query";

import { CompleteWorkspace } from "@/components/dashboard/complete-workspace";
import { WorkspaceSwitcher } from "@/components/dashboard/workspace-switcher";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError, setAssertedWorkspace } from "@/lib/api";
import { signOut, useSession } from "@/lib/auth-client";
import { getProfile } from "@/components/settings/api";
import { getTenant } from "@/lib/tenant";
import { cn } from "@/lib/utils";
import { onWorkspaceChange } from "@/lib/workspaces";

interface NavItem {
  href: Route;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  { href: "/overview" as Route, label: "Overview", icon: LayoutDashboard },
  { href: "/products" as Route, label: "Products", icon: Package },
  { href: "/orders" as Route, label: "Orders", icon: ShoppingCart },
  { href: "/knowledge" as Route, label: "Knowledge", icon: BookOpen },
  {
    href: "/conversations" as Route,
    label: "Conversations",
    icon: MessagesSquare,
  },
  { href: "/playground" as Route, label: "Playground", icon: FlaskConical },
  { href: "/settings/agent" as Route, label: "Agent", icon: Bot },
  { href: "/integrations" as Route, label: "Integrations", icon: Plug },
  { href: "/billing" as Route, label: "Billing", icon: CreditCard },
  { href: "/settings" as Route, label: "Settings", icon: Settings },
];

function SidebarNav() {
  const pathname = usePathname();
  // Longest matching prefix wins, so /settings/agent highlights "Agent" alone
  // and not also "Settings" (/settings is a prefix of it).
  const activeHref = NAV_ITEMS.reduce<string | null>((best, { href }) => {
    if (pathname === href || pathname.startsWith(`${href}/`)) {
      if (best === null || href.length > best.length) return href;
    }
    return best;
  }, null);
  return (
    <nav className="flex flex-1 flex-col gap-1 p-3">
      {NAV_ITEMS.map(({ href, label, icon: Icon }) => {
        const active = href === activeHref;
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <Icon className="size-4 shrink-0" aria-hidden />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

function LoadingShell() {
  return (
    <div className="flex min-h-dvh">
      <div className="hidden w-60 shrink-0 border-r border-border md:block">
        <div className="flex flex-col gap-3 p-4">
          <Skeleton className="h-6 w-24" />
          {Array.from({ length: NAV_ITEMS.length }, (_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      </div>
      <div className="flex-1">
        <div className="flex h-14 items-center justify-between border-b border-border px-6">
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-8 w-24" />
        </div>
        <div className="space-y-4 p-6">
          <Skeleton className="h-8 w-56" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    </div>
  );
}

export function DashboardShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { data: session, isPending } = useSession();

  React.useEffect(() => {
    if (!isPending && !session) {
      router.replace("/login");
    }
  }, [isPending, session, router]);

  // Tenant profile drives the topbar name; a 403 "no_tenant" means signup's
  // provisioning step never completed — recover in place instead of 403ing
  // every page.
  const tenantQuery = useQuery({
    queryKey: ["tenant"],
    queryFn: getTenant,
    enabled: !!session,
    staleTime: 60_000,
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status < 500) && failureCount < 2,
  });

  // Own identity — shares the ["profile"] cache with Settings' profile card.
  // platformAdmin drives the Admin panel item in the account menu; the flag is
  // only ever about the CALLER (the /platform surface itself 404s non-admins).
  const profileQuery = useQuery({
    queryKey: ["profile"],
    queryFn: getProfile,
    enabled: !!session,
    staleTime: 5 * 60_000,
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status < 500) && failureCount < 2,
  });
  const isPlatformAdmin = profileQuery.data?.platformAdmin === true;

  // Stale-tab belts (v1.2 multi-workspace): (1) record which workspace this
  // tab believes is active — apiFetch echoes it as X-Chaty-Workspace and the
  // server 409s if another tab switched underneath us; (2) when another tab
  // announces a switch, reload — this tab's whole render is tenant-stale.
  const activeTenantId = tenantQuery.data?.tenant.id ?? null;
  React.useEffect(() => {
    setAssertedWorkspace(activeTenantId);
    return () => setAssertedWorkspace(null);
  }, [activeTenantId]);

  React.useEffect(
    () => onWorkspaceChange(() => window.location.reload()),
    [],
  );

  if (isPending) return <LoadingShell />;
  if (!session) return null; // redirecting

  const needsBootstrap =
    tenantQuery.error instanceof ApiError &&
    tenantQuery.error.status === 403 &&
    tenantQuery.error.code === "no_tenant";

  const workspaceName =
    tenantQuery.data?.tenant.name || session.user.name || "Your workspace";

  async function handleSignOut() {
    await signOut();
    router.push("/login");
    router.refresh();
  }

  return (
    <div className="flex min-h-dvh">
      {/* Sidebar (≥ md) */}
      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-border bg-card md:flex">
        <div className="flex h-14 items-center gap-2 border-b border-border px-5 font-semibold">
          <MessageSquareText className="size-5" aria-hidden />
          chaty
        </div>
        <SidebarNav />
        <div className="border-t border-border p-4 text-xs text-muted-foreground">
          v1 pilot build
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Topbar */}
        <header className="sticky top-0 z-40 flex h-14 items-center gap-3 border-b border-border bg-background/85 px-4 backdrop-blur sm:px-6">
          {/* Mobile nav */}
          <div className="md:hidden">
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="Open navigation"
                className="flex h-9 w-9 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Menu className="size-5" aria-hidden />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {NAV_ITEMS.map(({ href, label, icon: Icon }) => (
                  <DropdownMenuItem
                    key={href}
                    onSelect={() => router.push(href)}
                  >
                    <Icon aria-hidden />
                    {label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="min-w-0 flex-1">
            <WorkspaceSwitcher fallbackName={workspaceName} />
          </div>

          <ThemeToggle />

          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label="Account menu"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground uppercase focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              {(session.user.name || session.user.email || "?").slice(0, 1)}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel className="max-w-56 truncate">
                {session.user.email}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => router.push("/settings")}>
                <Settings aria-hidden />
                Settings
              </DropdownMenuItem>
              {isPlatformAdmin ? (
                <DropdownMenuItem onSelect={() => router.push("/platform")}>
                  <ShieldCheck aria-hidden />
                  Admin panel
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => void handleSignOut()}>
                <LogOut aria-hidden />
                Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 p-4 sm:p-6">
          {needsBootstrap ? <CompleteWorkspace /> : children}
        </main>
      </div>
    </div>
  );
}
