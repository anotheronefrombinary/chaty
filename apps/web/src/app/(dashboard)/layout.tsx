import { DashboardShell } from "@/components/dashboard/shell";

/**
 * Session-guarded dashboard chrome. The guard lives in DashboardShell via
 * the auth-client `useSession` contract; server-side enforcement of every
 * /api/admin/* call is the API layer's job regardless of what renders here.
 */
export default function DashboardLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <DashboardShell>{children}</DashboardShell>;
}
