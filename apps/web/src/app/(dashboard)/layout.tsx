import { LowCreditBanner } from "@/components/billing/low-credit-banner";
import { DashboardShell } from "@/components/dashboard/shell";

/**
 * Session-guarded dashboard chrome. The guard lives in DashboardShell via
 * the auth-client `useSession` contract; server-side enforcement of every
 * /api/admin/* call is the API layer's job regardless of what renders here.
 *
 * LowCreditBanner rides above every page (SPEC §5.5): a persistent low-/zero-
 * credit warning that links to Billing. It renders nothing when the balance is
 * healthy or still loading.
 */
export default function DashboardLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <DashboardShell>
      <LowCreditBanner />
      {children}
    </DashboardShell>
  );
}
