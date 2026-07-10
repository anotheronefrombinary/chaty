"use client";

import * as React from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Headset,
  Loader2,
  Mail,
  Phone,
  ShoppingBag,
  StickyNote,
  Undo2,
  UserRound,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { TagChip } from "@/components/tags/tag-chip";
import { TagPicker } from "@/components/tags/tag-picker";
import {
  createTag,
  listTags,
  type CreateTagBody,
  type Tag,
} from "@/components/tags/api";
import { ApiError } from "@/lib/api";
import { formatRelativeTime } from "@/lib/format";
import {
  assignConversationTag,
  conversationStatusMeta,
  customerLabel,
  getConversation,
  getConversationMarking,
  handbackConversation,
  replyToConversation,
  saveConversationNotes,
  takeoverConversation,
  unassignConversationTag,
  type ConversationDetail as ConversationDetailData,
  type ConversationMarking,
  type MarkingTarget,
  type OrderSummary,
} from "./api";
import { Composer } from "./composer";
import { Transcript } from "./transcript";
import { useConversationStream } from "./use-conversation-stream";

interface Props {
  conversationId: string;
  /** Shown on narrow screens to return to the list. */
  onBack?: () => void;
}

export function ConversationDetail({ conversationId, onBack }: Props) {
  const queryClient = useQueryClient();

  const detailQuery = useQuery({
    queryKey: ["conversation", conversationId],
    queryFn: () => getConversation(conversationId),
    staleTime: 15_000,
  });
  const markingQuery = useQuery({
    queryKey: ["conversation-marking", conversationId],
    queryFn: () => getConversationMarking(conversationId),
    staleTime: 15_000,
  });
  const paletteQuery = useQuery({
    queryKey: ["tags"],
    queryFn: listTags,
    staleTime: 60_000,
  });

  // Live channel (§11.4): a wake hint → re-read the authoritative transcript.
  const wake = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["conversation", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["conversation-marking", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
  }, [queryClient, conversationId]);
  const { connected } = useConversationStream(conversationId, true, wake);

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

      {detailQuery.isPending ? (
        <DetailSkeleton />
      ) : detailQuery.isError ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm text-muted-foreground">
            Couldn&apos;t load this conversation.
          </p>
          <Button variant="outline" size="sm" onClick={() => void detailQuery.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <DetailBody
          conversationId={conversationId}
          data={detailQuery.data}
          marking={markingQuery.data}
          palette={paletteQuery.data ?? []}
          live={connected}
        />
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

function DetailBody({
  conversationId,
  data,
  marking,
  palette,
  live,
}: {
  conversationId: string;
  data: ConversationDetailData;
  marking: ConversationMarking | undefined;
  palette: Tag[];
  live: boolean;
}) {
  const queryClient = useQueryClient();
  const { conversation, customer, handoffs, messages } = data;
  const status = conversationStatusMeta(conversation.status);
  const name = customerLabel({
    name: customer?.name ?? null,
    email: customer?.email ?? null,
    anonId: customer?.anonId ?? null,
  });

  const invalidateThread = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["conversation", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
  }, [queryClient, conversationId]);

  const takeover = useMutation({
    mutationFn: () => takeoverConversation(conversationId),
    onSuccess: () => {
      toast.success("You've taken over — the AI is paused for this chat.");
      invalidateThread();
    },
    onError: (e) => toast.error(errorMessage(e, "Couldn't take over.")),
  });

  const handback = useMutation({
    mutationFn: () => handbackConversation(conversationId),
    onSuccess: () => {
      toast.success("Handed back to the AI.");
      invalidateThread();
    },
    onError: (e) => toast.error(errorMessage(e, "Couldn't hand back.")),
  });

  const [replyReset, setReplyReset] = React.useState(0);
  const reply = useMutation({
    mutationFn: (message: string) => replyToConversation(conversationId, message),
    onSuccess: () => {
      setReplyReset((n) => n + 1);
      invalidateThread();
    },
    onError: (e) => toast.error(errorMessage(e, "Couldn't send your reply.")),
  });

  const isHuman = conversation.status === "human";
  const canTakeOver = conversation.status === "ai" || conversation.status === "handoff";
  const isClosed = conversation.status === "closed";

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
            {live ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-success">
                <span className="size-1.5 animate-pulse rounded-full bg-success" aria-hidden />
                Live
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {conversation.channel} · started{" "}
            {conversation.createdAt ? formatRelativeTime(conversation.createdAt) : "—"} ·{" "}
            {messages.length} message{messages.length === 1 ? "" : "s"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canTakeOver ? (
            <Button
              size="sm"
              onClick={() => takeover.mutate()}
              disabled={takeover.isPending}
            >
              {takeover.isPending ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <Headset aria-hidden />
              )}
              Take over
            </Button>
          ) : null}
          {isHuman ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => handback.mutate()}
              disabled={handback.isPending}
            >
              {handback.isPending ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <Undo2 aria-hidden />
              )}
              Hand back to AI
            </Button>
          ) : null}
        </div>
      </div>

      {/* Conversation tags */}
      <TagRow
        target="conversation"
        conversationId={conversationId}
        assigned={marking?.conversation ?? []}
        palette={palette}
        loading={marking === undefined}
      />

      {/* Body: transcript (+ composer) + customer sidebar */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_280px]">
        <div className="flex min-h-0 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {isHuman ? <TakeoverBanner /> : null}
            {handoffs.length > 0 ? <HandoffBanner handoffs={handoffs} /> : null}
            <Transcript messages={messages} />
          </div>
          {isHuman ? (
            <Composer
              onSend={(message) => reply.mutate(message)}
              sending={reply.isPending}
              resetSignal={replyReset}
            />
          ) : isClosed ? null : (
            <div className="border-t border-border px-4 py-2.5 text-center text-xs text-muted-foreground">
              The AI is handling this chat. <span className="font-medium text-foreground">Take over</span> to reply yourself.
            </div>
          )}
        </div>

        <aside className="border-t border-border p-4 lg:border-t-0 lg:border-l">
          <CustomerSidebar
            conversationId={conversationId}
            customer={customer}
            marking={marking}
            palette={palette}
          />
        </aside>
      </div>
    </div>
  );
}

function TakeoverBanner() {
  return (
    <div className="mb-4 flex items-center gap-2 rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-success">
      <Headset className="size-4 shrink-0" aria-hidden />
      <span>
        <span className="font-medium">You&apos;re handling this conversation.</span> The AI is
        paused here until you hand it back.
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tags — one section reused for the conversation row and the customer sidebar.
// ---------------------------------------------------------------------------

function TagRow({
  target,
  conversationId,
  assigned,
  palette,
  loading,
}: {
  target: MarkingTarget;
  conversationId: string;
  assigned: Tag[];
  palette: Tag[];
  loading: boolean;
}) {
  const controls = useTagControls(target, conversationId);
  const assignedIds = React.useMemo(() => new Set(assigned.map((t) => t.id)), [assigned]);

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2">
      {loading ? (
        <Skeleton className="h-5 w-24" />
      ) : (
        <>
          {assigned.length === 0 ? (
            <span className="text-xs text-muted-foreground">No tags</span>
          ) : (
            assigned.map((tag) => (
              <TagChip
                key={tag.id}
                tag={tag}
                onRemove={() => controls.unassign(tag.id)}
                removing={controls.pending}
              />
            ))
          )}
          <TagPicker
            palette={palette}
            assignedIds={assignedIds}
            onAssign={controls.assign}
            onUnassign={controls.unassign}
            onCreate={controls.createAndAssign}
            disabled={controls.pending}
            label="Add tag"
          />
        </>
      )}
    </div>
  );
}

/** Assign/unassign/create-and-assign for one marking target, with cache refresh. */
function useTagControls(target: MarkingTarget, conversationId: string) {
  const queryClient = useQueryClient();
  const [pending, setPending] = React.useState(false);

  const refresh = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["conversation-marking", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["tags"] });
  }, [queryClient, conversationId]);

  const run = React.useCallback(
    async (fn: () => Promise<unknown>, failMsg: string) => {
      setPending(true);
      try {
        await fn();
        refresh();
      } catch (e) {
        toast.error(errorMessage(e, failMsg));
      } finally {
        setPending(false);
      }
    },
    [refresh],
  );

  const assign = React.useCallback(
    (tagId: string) => void run(() => assignConversationTag(conversationId, target, tagId), "Couldn't add tag."),
    [run, conversationId, target],
  );
  const unassign = React.useCallback(
    (tagId: string) => void run(() => unassignConversationTag(conversationId, target, tagId), "Couldn't remove tag."),
    [run, conversationId, target],
  );
  const createAndAssign = React.useCallback(
    (body: CreateTagBody) =>
      void run(async () => {
        const tag = await createTag(body);
        await assignConversationTag(conversationId, target, tag.id);
      }, "Couldn't create tag."),
    [run, conversationId, target],
  );

  return { assign, unassign, createAndAssign, pending };
}

// ---------------------------------------------------------------------------
// Customer sidebar
// ---------------------------------------------------------------------------

function CustomerSidebar({
  conversationId,
  customer,
  marking,
  palette,
}: {
  conversationId: string;
  customer: ConversationDetailData["customer"];
  marking: ConversationMarking | undefined;
  palette: Tag[];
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
            <dd>{customer?.createdAt ? formatRelativeTime(customer.createdAt) : "—"}</dd>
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
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          Customer tags
        </h3>
        {marking === undefined ? (
          <Skeleton className="h-5 w-24" />
        ) : !marking.hasCustomer ? (
          <p className="text-sm text-muted-foreground">No customer on this thread.</p>
        ) : (
          <CustomerTags
            conversationId={conversationId}
            assigned={marking.customer ?? []}
            palette={palette}
          />
        )}
      </section>

      <section>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <StickyNote className="size-3.5" aria-hidden />
          Notes
        </h3>
        {marking === undefined ? (
          <Skeleton className="h-16 w-full" />
        ) : !marking.hasCustomer ? (
          <p className="text-sm text-muted-foreground">No customer to note.</p>
        ) : (
          <NotesEditor
            key={conversationId}
            conversationId={conversationId}
            initialNotes={marking.notes}
            available={marking.notesAvailable}
          />
        )}
      </section>

      <section>
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          <ShoppingBag className="size-3.5" aria-hidden />
          Past orders
        </h3>
        {marking === undefined ? (
          <Skeleton className="h-10 w-full" />
        ) : (
          <PastOrders orders={marking.orders} />
        )}
      </section>
    </div>
  );
}

function CustomerTags({
  conversationId,
  assigned,
  palette,
}: {
  conversationId: string;
  assigned: Tag[];
  palette: Tag[];
}) {
  const controls = useTagControls("customer", conversationId);
  const assignedIds = React.useMemo(() => new Set(assigned.map((t) => t.id)), [assigned]);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {assigned.map((tag) => (
        <TagChip
          key={tag.id}
          tag={tag}
          onRemove={() => controls.unassign(tag.id)}
          removing={controls.pending}
        />
      ))}
      <TagPicker
        palette={palette}
        assignedIds={assignedIds}
        onAssign={controls.assign}
        onUnassign={controls.unassign}
        onCreate={controls.createAndAssign}
        disabled={controls.pending}
        label={assigned.length === 0 ? "Add tag" : "Tag"}
      />
    </div>
  );
}

function NotesEditor({
  conversationId,
  initialNotes,
  available,
}: {
  conversationId: string;
  initialNotes: string | null;
  available: boolean;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = React.useState(initialNotes ?? "");

  React.useEffect(() => {
    setDraft(initialNotes ?? "");
  }, [initialNotes]);

  const save = useMutation({
    mutationFn: (notes: string) => saveConversationNotes(conversationId, notes),
    onSuccess: (result) => {
      if (!result.notesAvailable) {
        toast.error("Notes aren't available yet — the storage column is pending.");
        return;
      }
      toast.success("Notes saved.");
      void queryClient.invalidateQueries({ queryKey: ["conversation-marking", conversationId] });
    },
    onError: (e) => toast.error(errorMessage(e, "Couldn't save notes.")),
  });

  const dirty = draft !== (initialNotes ?? "");

  if (!available) {
    return (
      <div className="flex flex-col gap-2">
        <Textarea
          value={draft}
          disabled
          rows={3}
          placeholder="Notes are unavailable until the storage column ships."
          className="resize-none"
        />
        <p className="text-[11px] text-muted-foreground">
          Free-form notes need an <code>end_users.notes</code> column (flagged to ops).
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={4}
        maxLength={5000}
        placeholder="Private notes about this customer…"
        className="resize-none"
        aria-label="Customer notes"
      />
      <div className="flex items-center justify-end">
        <Button
          size="sm"
          variant="outline"
          onClick={() => save.mutate(draft)}
          disabled={!dirty || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save notes"}
        </Button>
      </div>
    </div>
  );
}

function PastOrders({ orders }: { orders: OrderSummary[] }) {
  if (orders.length === 0) {
    return <p className="text-sm text-muted-foreground">No orders yet.</p>;
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {orders.map((o) => (
        <li key={o.id}>
          <Link
            href={{ pathname: "/orders", query: { id: o.id } }}
            className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm transition-colors hover:bg-accent"
          >
            <span className="min-w-0">
              <span className="font-medium">
                {o.total} {o.currency}
              </span>
              <span className="ml-1.5 text-xs text-muted-foreground">
                {o.itemCount} item{o.itemCount === 1 ? "" : "s"}
              </span>
            </span>
            <span className="flex items-center gap-2">
              <Badge variant="outline" className="shrink-0 capitalize">
                {o.status}
              </Badge>
              {o.createdAt ? (
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {formatRelativeTime(o.createdAt)}
                </span>
              ) : null}
            </span>
          </Link>
        </li>
      ))}
    </ul>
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

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.message) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
