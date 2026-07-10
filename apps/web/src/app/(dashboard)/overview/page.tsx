import type { Metadata } from "next";

import { OverviewClient } from "@/components/billing/overview-client";
import { ResumeOnboardingBanner } from "@/components/onboarding/resume-onboarding-banner";
import { ConversationAnalytics } from "./conversation-analytics";
import { UnansweredQuestions } from "./unanswered-questions";

export const metadata: Metadata = { title: "Overview" };

export default function OverviewPage() {
  return (
    <div className="flex flex-col gap-6">
      <ResumeOnboardingBanner />
      <OverviewClient />
      <div className="grid gap-6 lg:grid-cols-2">
        <ConversationAnalytics />
        <UnansweredQuestions />
      </div>
    </div>
  );
}
