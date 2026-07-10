import type { Metadata } from "next";

import { OverviewClient } from "@/components/billing/overview-client";
import { ResumeOnboardingBanner } from "@/components/onboarding/resume-onboarding-banner";
import { UnansweredQuestions } from "./unanswered-questions";

export const metadata: Metadata = { title: "Overview" };

export default function OverviewPage() {
  return (
    <div className="flex flex-col gap-6">
      <ResumeOnboardingBanner />
      <OverviewClient />
      <UnansweredQuestions />
    </div>
  );
}
