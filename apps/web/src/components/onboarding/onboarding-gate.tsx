"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import type { Route } from "next";
import { useQuery } from "@tanstack/react-query";

import { ApiError } from "@/lib/api";
import { useSession } from "@/lib/auth-client";
import { getTenant } from "@/lib/tenant";
import { readOnboardingState } from "./api";

/**
 * First-login redirect to the onboarding wizard (SPEC §15.2 "first login").
 * Renders nothing — an effect-only gate mounted inside the dashboard chrome.
 *
 * It nudges a not-yet-onboarded owner from the default landing (/overview) into
 * the wizard, but only ONCE per browser session (sessionStorage) so "I'll
 * finish later" is never a redirect trap. It shares the ["tenant"] query with
 * the shell (no extra fetch) and stays out of the shell's own no-session /
 * no-tenant handling.
 */
/** Exported so the workspace switcher can re-arm the gate after a switch. */
export const ONBOARDING_REDIRECT_FLAG = "chaty:onboarding-redirected";

export function OnboardingGate() {
  const router = useRouter();
  const pathname = usePathname();
  const { data: session, isPending } = useSession();

  const tenantQuery = useQuery({
    queryKey: ["tenant"],
    queryFn: getTenant,
    enabled: !!session,
    staleTime: 60_000,
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status < 500) && failureCount < 2,
  });

  React.useEffect(() => {
    if (isPending || !session) return;
    if (!tenantQuery.data) return; // no tenant yet → shell shows CompleteWorkspace
    if (pathname !== "/overview") return; // only intercept the default landing

    const { onboarded } = readOnboardingState(tenantQuery.data.tenant);
    if (onboarded) return;

    try {
      if (window.sessionStorage.getItem(ONBOARDING_REDIRECT_FLAG) === "1")
        return;
      window.sessionStorage.setItem(ONBOARDING_REDIRECT_FLAG, "1");
    } catch {
      // sessionStorage unavailable — fall through and redirect once anyway
    }
    router.replace("/onboarding" as Route);
  }, [isPending, session, tenantQuery.data, pathname, router]);

  return null;
}
