"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Lightbulb, PenLine, X } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  approveFaqDraft,
  dismissFaqDraft,
  listFaqDrafts,
  type FaqDraftView,
} from "@/components/faq-drafts/api";
import { formatRelativeTime } from "@/lib/format";

/**
 * Overview "Suggested FAQs" — the §16.6 flywheel review queue. The nightly job
 * clusters recurring knowledge-gap misses ("Customers asked X and your docs
 * don't answer it") into pending drafts; the owner writes the answer and
 * one-click approves each into a real `faq` document (which the ingest pipeline
 * then makes searchable). This closes the loop the Unanswered-questions card
 * opens: from "what the agent couldn't answer" to "teach it the answer".
 */
export function SuggestedFaqs() {
  const query = useQuery({
    queryKey: ["faq-drafts", "pending"],
    queryFn: () => listFaqDrafts(6),
    staleTime: 30_000,
  });

  const items = query.data ?? [];

  return (
    <Card className="flex flex-col">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Lightbulb className="size-4" aria-hidden />
          Suggested FAQs
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {query.isPending ? (
          <div className="flex flex-col gap-2.5">
            {Array.from({ length: 3 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : query.isError ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Couldn&apos;t load suggested FAQs.
          </p>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No suggested FAQs yet — as customers ask questions your docs
            can&apos;t answer, drafts to approve will appear here.
          </p>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted-foreground">
              Customers asked these and your docs didn&apos;t answer. Write the
              answer once and approve it into your knowledge.
            </p>
            <ul className="flex flex-1 flex-col gap-2">
              {items.map((draft) => (
                <SuggestedFaqRow key={draft.id} draft={draft} />
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function SuggestedFaqRow({ draft }: { draft: FaqDraftView }) {
  const queryClient = useQueryClient();
  const [writing, setWriting] = useState(false);
  const [answer, setAnswer] = useState("");

  function refresh() {
    void queryClient.invalidateQueries({ queryKey: ["faq-drafts"] });
    // The gap should drop off the unanswered list once taught.
    void queryClient.invalidateQueries({ queryKey: ["conversations", "unanswered"] });
  }

  const approve = useMutation({
    mutationFn: () => approveFaqDraft(draft.id, answer.trim()),
    onSuccess: () => {
      toast.success("FAQ published to your knowledge — it will be searchable shortly.");
      setWriting(false);
      setAnswer("");
      refresh();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "Could not approve."),
  });

  const dismiss = useMutation({
    mutationFn: () => dismissFaqDraft(draft.id),
    onSuccess: () => {
      toast.success("Suggestion dismissed.");
      refresh();
    },
    onError: (err: unknown) => toast.error(err instanceof Error ? err.message : "Could not dismiss."),
  });

  const busy = approve.isPending || dismiss.isPending;

  return (
    <li className="rounded-md border border-border p-2.5">
      <div className="flex items-start justify-between gap-3">
        <span className="min-w-0 flex-1">
          <span className="block text-sm" title={draft.questionDisplay}>
            {draft.questionDisplay}
          </span>
          {draft.lastAskedAt ? (
            <span className="text-xs text-muted-foreground">
              last asked {formatRelativeTime(draft.lastAskedAt)}
            </span>
          ) : null}
        </span>
        <Badge variant="warning" className="shrink-0 tabular-nums">
          {draft.askCount}×
        </Badge>
      </div>

      {writing ? (
        <div className="mt-2 flex flex-col gap-2">
          <Textarea
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            placeholder="Write the answer customers should get…"
            rows={3}
            disabled={busy}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              onClick={() => approve.mutate()}
              disabled={busy || answer.trim() === ""}
            >
              <Check aria-hidden />
              Approve &amp; publish
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setWriting(false);
                setAnswer("");
              }}
              disabled={busy}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setWriting(true)} disabled={busy}>
            <PenLine aria-hidden />
            Write answer
          </Button>
          <Button size="sm" variant="ghost" onClick={() => dismiss.mutate()} disabled={busy}>
            <X aria-hidden />
            Dismiss
          </Button>
        </div>
      )}
    </li>
  );
}
