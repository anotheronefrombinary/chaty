"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  Headset,
  Mail,
  Phone,
  ShoppingBag,
  Tag,
  UserRound,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/format";
import {
  conversationStatusMeta,
  customerLabel,
  getConversation,
  type ConversationDetail as ConversationDetailData,
} from "./api";
import { Transcript } from "./transcript";

interface Props {
  conversationId: string;
  /** Shown on narrow screens to return to the list. */
  onBack?: () => void;
}

export function ConversationDetail({ conversationId, onBack }: Props) {
  const query = useQuery({
    queryKey: ["conversation", conversationId],
    queryFn: () => getConversation(conversationId),
    staleTime: 15_000,
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      {onBack ? (
        <div className="border-b border-border p-2 lg:hidden">
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeft aria-hidden />
            All conversations
          </Button>
        </div>
      ) : null}

      {query.isPending ? (
        <DetailSkeleton />
      ) : query.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm text-muted-foreground">
            Couldn&apos;t load this conversation.
          </p>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <DetailBody data={query.data} />
      )}
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-5">
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-4 w-40" />
      <div className="mt-2 flex flex-col gap-4">
        <Skeleton className="h-16 w-2/3" />
        <Skeleton className="ml-auto h-16 w-2/3" />
        <Skeleton className="h-24 w-3/4" />
      </div>
    </div>
  );
}

function DetailBody({ data }: { data: ConversationDetailData }) {
  const { conversation, customer, handoffs, messages } = data;
  const status = conversationStatusMeta(conversation.status);
  const name = customerLabel({
    name: customer?.name ?? null,
    email: customer?.email ?? null,
    anonId: customer?.anonId ?? null,
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-base font-semibold" title={name}>
              {name}
            </h2>
            <Badge variant={status.tone}>{status.label}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {conversation.channel} · started{" "}
            {conversation.createdAt
              ? formatRelativeTime(conversation.createdAt)
              : "—"}{" "}
            · {messages.length} message{messages.length === 1 ? "" : "s"}
          </p>
        </div>
        {/* Take-over is phase 2 (SPEC §15.2: live human takeover ships with the
            inbox). Rendered disabled with a hint so the affordance is visible. */}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled
            title="Phase 2 — live human takeover ships with the inbox"
          >
            <Headset aria-hidden />
            Take over
          </Button>
          <span className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
            Phase 2
          </span>
        </div>
      </div>

      {/* Tag chips placeholder */}
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <Tag className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="text-xs text-muted-foreground">No tags yet</span>
        <button
          type="button"
          disabled
          title="Phase 2 — tagging"
          className="rounded-full border border-dashed border-border px-2 py-0.5 text-[11px] text-muted-foreground opacity-60"
        >
          + Add tag
        </button>
      </div>

      {/* Body: transcript + customer sidebar */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_260px]">
        <div className="min-h-0 overflow-y-auto p-4">
          {handoffs.length > 0 ? <HandoffBanner handoffs={handoffs} /> : null}
          <Transcript messages={messages} />
        </div>
        <aside className="border-t border-border p-4 lg:border-t-0 lg:border-l">
          <CustomerSidebar customer={customer} />
        </aside>
      </div>
    </div>
  );
}

function HandoffBanner({
  handoffs,
}: {
  handoffs: ConversationDetailData["handoffs"];
}) {
  return (
    <div className="mb-4 flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3">
      <div className="flex items-center gap-2 text-sm font-medium text-warning-foreground">
        <Headset className="size-4" aria-hidden />
        Human handoff requested
      </div>
      {handoffs.map((h) => (
        <div key={h.id} className="text-xs text-muted-foreground">
          {h.reason ? <p className="text-foreground">{h.reason}</p> : null}
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {h.contactEmail ? (
              <span className="inline-flex items-center gap-1">
                <Mail className="size-3" aria-hidden />
                {h.contactEmail}
              </span>
            ) : null}
            {h.contactPhone ? (
              <span className="inline-flex items-center gap-1">
                <Phone className="size-3" aria-hidden />
                {h.contactPhone}
              </span>
            ) : null}
            {h.createdAt ? <span>{formatRelativeTime(h.createdAt)}</span> : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function CustomerSidebar({
  customer,
}: {
  customer: ConversationDetailData["customer"];
}) {
  return (
    <div className="flex flex-col gap-5">
      <section>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <UserRound className="size-3.5" aria-hidden />
          Customer
        </h3>
        <dl className="flex flex-col gap-2 text-sm">
          <div>
            <dt className="text-xs text-muted-foreground">Name</dt>
            <dd className="break-words">{customer?.name || "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Email</dt>
            <dd className="break-words">{customer?.email || "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">First seen</dt>
            <dd>
              {customer?.createdAt
                ? formatRelativeTime(customer.createdAt)
                : "—"}
            </dd>
          </div>
        </dl>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Memory summary
        </h3>
        <p className="text-sm text-muted-foreground">
          {customer?.memorySummary && customer.memorySummary.trim() !== ""
            ? customer.memorySummary
            : "No summary yet."}
        </p>
      </section>

      <section>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <ShoppingBag className="size-3.5" aria-hidden />
          Past orders
        </h3>
        <p className="text-sm text-muted-foreground">
          Orders appear here once the orders module ships (phase 2).
        </p>
      </section>
    </div>
  );
}
