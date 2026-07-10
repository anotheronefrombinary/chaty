"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, Mail, PartyPopper } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { StepCard, StepFooter, type StepProps } from "./step-shared";

interface WidgetSettingsResponse {
  embed: {
    publicKey: string;
    scriptUrl: string;
    iframeUrl: string;
    snippet: string;
  };
}

function getEmbed(): Promise<WidgetSettingsResponse> {
  return apiFetch<WidgetSettingsResponse>("/api/admin/widget-settings");
}

export function StepEmbed({ tenant, onBack, onFinish, finishing }: StepProps) {
  const [copied, setCopied] = React.useState(false);

  const embedQuery = useQuery({
    queryKey: ["widget-settings", "embed"],
    queryFn: getEmbed,
    staleTime: 60_000,
  });
  const snippet = embedQuery.data?.embed.snippet ?? "";

  async function copy() {
    if (!snippet) return;
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      toast.success("Embed code copied");
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Couldn't copy — select the code and copy it manually.");
    }
  }

  const mailto = React.useMemo(() => {
    if (!snippet) return "#";
    const subject = encodeURIComponent(
      `Install the ${tenant.name} chat widget`,
    );
    const body = encodeURIComponent(
      `Hi,\n\nPlease add this snippet just before the closing </body> tag on every page of our website:\n\n${snippet}\n\nThat's it — the chat bubble will appear automatically.\n\nThanks!`,
    );
    return `mailto:?subject=${subject}&body=${body}`;
  }, [snippet, tenant.name]);

  return (
    <StepCard
      title="Put your agent on your site"
      description="Paste this one line into your website's HTML, just before </body>. The chat bubble appears automatically — no other setup."
    >
      {embedQuery.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : embedQuery.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-muted-foreground">
            Couldn&apos;t load your embed code.
          </p>
          <Button variant="outline" size="sm" onClick={() => void embedQuery.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-3">
            <code className="text-xs break-all text-foreground">{snippet}</code>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={copy}>
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? "Copied" : "Copy embed code"}
            </Button>
            <a href={mailto}>
              <Button variant="outline">
                <Mail aria-hidden />
                Send to my developer
              </Button>
            </a>
          </div>
        </div>
      )}

      <div className="flex items-start gap-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
        <PartyPopper className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <p className="text-sm text-muted-foreground">
          That&apos;s the last step. Finish setup and your agent is live —
          you&apos;ll land on your dashboard where every conversation shows up.
        </p>
      </div>

      <StepFooter
        onBack={onBack}
        onPrimary={() => onFinish?.()}
        primaryLabel="Finish setup"
        primaryLoading={finishing}
      />
    </StepCard>
  );
}
