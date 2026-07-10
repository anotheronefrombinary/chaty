import { LowCreditBanner } from "@/components/billing/low-credit-banner";
import { DashboardShell } from "@/components/dashboard/shell";
import { OnboardingGate } from "@/components/onboarding/onboarding-gate";

/**
 * Session-guarded dashboard chrome. The guard lives in DashboardShell via
 * the auth-client `useSession` contract; server-side enforcement of every
 * /api/admin/* call is the API layer's job regardless of what renders here.
 *
 * OnboardingGate (effect-only, renders nothing) sends a not-yet-onboarded owner
 * into the wizard on first login (SPEC §15.2). LowCreditBanner rides above every
 * page (SPEC §5.5): a persistent low-/zero-credit warning that links to Billing.
 * It renders nothing when the balance is healthy or still loading.
 */
export default function DashboardLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <DashboardShell>
      <OnboardingGate />
      <LowCreditBanner />
      {children}
    </DashboardShell>
  );
}
