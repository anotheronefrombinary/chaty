"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Loader2,
  MessageSquareText,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";

import { BusinessFactsCard } from "@/components/agent-settings/business-facts-card";
import { saveAgentSettings } from "@/components/agent-settings/api";
import { FormField } from "@/components/form-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  createDocument,
  isDocumentBusy,
  listDocuments,
  type AdminDocument,
} from "@/lib/documents";
import { cn } from "@/lib/utils";
import { StepCard, StepFooter, type StepProps } from "./step-shared";

const TONE_PRESETS: { label: string; value: string }[] = [
  { label: "Friendly", value: "Warm, friendly, and approachable." },
  { label: "Professional", value: "Professional, precise, and concise." },
  { label: "Playful", value: "Playful and upbeat, with a light touch of humor." },
  { label: "Calm", value: "Calm, patient, and reassuring." },
];

/** Below this many chunks a crawl is "too thin" to lean on → interview mode. */
const THIN_CHUNK_THRESHOLD = 3;

type CrawlOutcome =
  | { kind: "none" }
  | { kind: "busy" }
  | { kind: "synced"; chunks: number }
  | { kind: "thin"; chunks: number }
  | { kind: "failed"; error: string | null };

function crawlOutcome(docs: AdminDocument[]): CrawlOutcome {
  const urlDocs = docs.filter((d) => d.type === "url");
  if (urlDocs.length === 0) return { kind: "none" };
  if (urlDocs.some(isDocumentBusy)) return { kind: "busy" };
  const newest = [...urlDocs].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  )[0]!;
  const totalChunks = urlDocs.reduce((sum, d) => sum + (d.chunkCount ?? 0), 0);
  if (newest.status === "failed" && totalChunks === 0) {
    return { kind: "failed", error: newest.error };
  }
  if (totalChunks < THIN_CHUNK_THRESHOLD) return { kind: "thin", chunks: totalChunks };
  return { kind: "synced", chunks: totalChunks };
}

export function StepKnowledge({ tenant, onContinue, onBack }: StepProps) {
  const queryClient = useQueryClient();
  const settings = (tenant.settings ?? {}) as Record<string, unknown>;

  const [about, setAbout] = React.useState(
    typeof settings.about === "string" ? settings.about : "",
  );
  const [tone, setTone] = React.useState(
    typeof settings.tone === "string" ? settings.tone : "",
  );
  const [saving, setSaving] = React.useState(false);

  const docsQuery = useQuery({
    queryKey: ["documents"],
    queryFn: listDocuments,
    refetchInterval: (query) => {
      const data = query.state.data as AdminDocument[] | undefined;
      return data && data.some(isDocumentBusy) ? 4000 : false;
    },
  });

  const outcome = docsQuery.data ? crawlOutcome(docsQuery.data) : { kind: "busy" as const };
  const interviewMode = outcome.kind === "none" || outcome.kind === "thin" || outcome.kind === "failed";

  const saveAboutTone = useMutation({
    mutationFn: () =>
      saveAgentSettings({
        ...(about.trim() !== "" ? { about: about.trim() } : {}),
        ...(tone.trim() !== "" ? { tone: tone.trim() } : {}),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["tenant"] });
    },
  });

  async function handleContinue() {
    setSaving(true);
    try {
      const aboutDirty = about.trim() !== (typeof settings.about === "string" ? settings.about : "");
      const toneDirty = tone.trim() !== (typeof settings.tone === "string" ? settings.tone : "");
      if ((about.trim() !== "" && aboutDirty) || (tone.trim() !== "" && toneDirty)) {
        await saveAboutTone.mutateAsync();
      }
      onContinue();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Couldn't save — try again",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <StepCard
      title="Teach your agent"
      description="While we read your site, confirm how your agent should sound and pin the facts customers ask about most."
    >
      <CrawlStatus outcome={outcome} loading={docsQuery.isPending} />

      {interviewMode ? <InterviewCallout outcome={outcome} /> : null}

      {/* About */}
      <FormField
        label="About your business"
        htmlFor="ob-about"
        hint="One or two sentences on what you sell and who you serve. Your agent uses this as context (never as a source of prices)."
      >
        <Textarea
          id="ob-about"
          rows={3}
          value={about}
          onChange={(e) => setAbout(e.target.value)}
          placeholder="We're a family-run shoe shop in Tbilisi selling handmade leather footwear, with delivery across Georgia."
        />
      </FormField>

      {/* Tone */}
      <div className="flex flex-col gap-2">
        <Label>Tone of voice</Label>
        <div className="flex flex-wrap gap-2">
          {TONE_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => setTone(preset.value)}
              className={cn(
                "cursor-pointer rounded-full border px-3 py-1.5 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tone === preset.value
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <Textarea
          rows={2}
          value={tone}
          onChange={(e) => setTone(e.target.value)}
          placeholder="Pick a preset above, or describe the voice in your own words."
          aria-label="Tone description"
        />
      </div>

      {/* Business facts (§16.1) — the reusable card writes through the real API. */}
      <BusinessFactsCard canEdit />

      {/* Interview-mode FAQ intake (§17.2) */}
      {interviewMode ? <QuickFaq /> : null}

      <StepFooter
        onBack={onBack}
        onPrimary={handleContinue}
        primaryLoading={saving}
      />
    </StepCard>
  );
}

function CrawlStatus({
  outcome,
  loading,
}: {
  outcome: CrawlOutcome;
  loading: boolean;
}) {
  if (loading || outcome.kind === "busy") {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-sm">
        <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        <span className="text-muted-foreground">
          Reading your website… this runs in the background — keep going below.
        </span>
      </div>
    );
  }
  if (outcome.kind === "synced") {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2.5 text-sm">
        <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden />
        <span>
          Your site is indexed — {outcome.chunks} passage
          {outcome.chunks === 1 ? "" : "s"} your agent can now answer from.
        </span>
      </div>
    );
  }
  return null; // interview-mode outcomes render the callout instead
}

function InterviewCallout({ outcome }: { outcome: CrawlOutcome }) {
  const reason =
    outcome.kind === "none"
      ? "No website connected."
      : outcome.kind === "failed"
        ? "We couldn't read your website."
        : "Your website didn't have much text we could use.";
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/10 p-3">
      <div className="flex items-center gap-2 text-sm font-medium text-warning-foreground">
        <TriangleAlert className="size-4 shrink-0" aria-hidden />
        {reason} Let&apos;s set you up by interview.
      </div>
      <p className="text-xs text-muted-foreground">
        Fill in the business facts below and add a few common questions and
        answers — that&apos;s all your agent needs to start answering accurately.
      </p>
    </div>
  );
}

/** A one-shot FAQ capture that creates a real `faq` document (§17.2 intake). */
function QuickFaq() {
  const queryClient = useQueryClient();
  const [content, setContent] = React.useState("");

  const add = useMutation({
    mutationFn: (text: string) =>
      createDocument({ type: "faq", title: "Onboarding FAQ", content: text }),
    onSuccess: async () => {
      toast.success("FAQ added — your agent can answer these now");
      setContent("");
      await queryClient.invalidateQueries({ queryKey: ["documents"] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Couldn't add FAQ"),
  });

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-4">
      <div className="flex items-center gap-2">
        <MessageSquareText className="size-4 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">Common questions & answers</p>
      </div>
      <p className="-mt-1 text-xs text-muted-foreground">
        One pair per block: a line starting with “Q:”, then its “A:”. Each pair
        becomes a searchable answer.
      </p>
      <Textarea
        rows={5}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        placeholder={`Q: How long does delivery take?\nA: 2–4 working days across Georgia.\n\nQ: Can I return an item?\nA: Yes — within 14 days, unworn, with the receipt.`}
      />
      <div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => add.mutate(content)}
          disabled={content.trim() === "" || add.isPending}
        >
          {add.isPending ? "Adding…" : "Add FAQ"}
        </Button>
      </div>
    </div>
  );
}
