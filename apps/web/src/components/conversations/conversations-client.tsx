"use client";

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, MessagesSquare, Search } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/format";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { cn } from "@/lib/utils";
import {
  conversationStatusMeta,
  customerLabel,
  listConversations,
  type ConversationListItem,
  type ConversationStatus,
} from "./api";
import { ConversationDetail } from "./conversation-detail";

const PAGE_SIZE = 20;

const STATUS_TABS: { value: ConversationStatus | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "ai", label: "AI" },
  { value: "human", label: "Human" },
  { value: "handoff", label: "Handoff" },
  { value: "closed", label: "Closed" },
];

// ---------------------------------------------------------------------------
// Per-browser "seen" store — clears the unread dot once the owner opens a
// thread. There is no per-admin read cursor in the schema (v1); the server
// `unread` flag marks genuinely-waiting threads, this narrows it to "waiting
// AND you haven't looked since the last message".
// ---------------------------------------------------------------------------
const SEEN_KEY = "chaty:conv-seen:v1";

function readSeen(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export function ConversationsClient() {
  const [status, setStatus] = React.useState<ConversationStatus | "all">("all");
  const [unreadOnly, setUnreadOnly] = React.useState(false);
  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);
  const [page, setPage] = React.useState(1);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [seen, setSeen] = React.useState<Record<string, string>>(() => readSeen());

  // Any filter change resets to the first page.
  React.useEffect(() => {
    setPage(1);
  }, [status, unreadOnly, search]);

  const query = useQuery({
    queryKey: ["conversations", status, unreadOnly, search, page],
    queryFn: () =>
      listConversations({
        ...(status !== "all" ? { status } : {}),
        ...(search !== "" ? { search } : {}),
        ...(unreadOnly ? { unread: true } : {}),
        page,
        pageSize: PAGE_SIZE,
      }),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  function markSeen(item: ConversationListItem) {
    const at = item.lastMessageAt ?? new Date().toISOString();
    setSeen((prev) => {
      const next = { ...prev, [item.id]: at };
      try {
        window.localStorage.setItem(SEEN_KEY, JSON.stringify(next));
      } catch {
        // storage disabled — the dot just won't persist across reloads
      }
      return next;
    });
  }

  function isUnread(item: ConversationListItem): boolean {
    if (!item.unread) return false;
    const seenAt = seen[item.id];
    if (!seenAt || !item.lastMessageAt) return true;
    return new Date(item.lastMessageAt).getTime() > new Date(seenAt).getTime();
  }

  function select(item: ConversationListItem) {
    setSelectedId(item.id);
    markSeen(item);
  }

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Conversations</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every chat your agent has had — and the ones that need you.
        </p>
      </div>

      {/* Filters */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="tablist"
          aria-label="Filter by status"
          className="flex flex-wrap gap-1 rounded-lg bg-muted p-1"
        >
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={status === tab.value}
              onClick={() => setStatus(tab.value)}
              className={cn(
                "cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                status === tab.value
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant={unreadOnly ? "default" : "outline"}
            size="sm"
            aria-pressed={unreadOnly}
            onClick={() => setUnreadOnly((v) => !v)}
          >
            Unread
          </Button>
          <div className="relative w-full sm:w-56">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              placeholder="Search chats…"
              className="pl-8"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              aria-label="Search conversations"
            />
          </div>
        </div>
      </div>

      {/* Master / detail */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(300px,360px)_1fr]">
        {/* List — hidden on mobile once a thread is open */}
        <div
          className={cn(
            "flex flex-col overflow-hidden rounded-xl border border-border bg-card",
            selectedId ? "hidden lg:flex" : "flex",
          )}
        >
          <div className="min-h-[24rem] flex-1">
            {query.isPending ? (
              <ListSkeleton />
            ) : query.isError ? (
              <ListError onRetry={() => void query.refetch()} />
            ) : items.length === 0 ? (
              <EmptyList
                filtered={status !== "all" || unreadOnly || search !== ""}
              />
            ) : (
              <ul className="divide-y divide-border">
                {items.map((item) => (
                  <ConversationRow
                    key={item.id}
                    item={item}
                    active={item.id === selectedId}
                    unread={isUnread(item)}
                    onSelect={() => select(item)}
                  />
                ))}
              </ul>
            )}
          </div>

          {total > PAGE_SIZE ? (
            <div className="flex items-center justify-between border-t border-border px-3 py-2 text-xs text-muted-foreground">
              <span>
                Page {page} of {totalPages} · {total}
              </span>
              <div className="flex gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Previous page"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft aria-hidden />
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Next page"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  <ChevronRight aria-hidden />
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        {/* Detail */}
        <div
          className={cn(
            "min-h-[28rem] overflow-hidden rounded-xl border border-border bg-card",
            selectedId ? "flex" : "hidden lg:flex",
          )}
        >
          {selectedId ? (
            <ConversationDetail
              conversationId={selectedId}
              onBack={() => setSelectedId(null)}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-muted-foreground">
              <MessagesSquare className="size-8 opacity-40" aria-hidden />
              <p className="text-sm">Select a conversation to read the transcript.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ConversationRow({
  item,
  active,
  unread,
  onSelect,
}: {
  item: ConversationListItem;
  active: boolean;
  unread: boolean;
  onSelect: () => void;
}) {
  const status = conversationStatusMeta(item.status);
  const name = customerLabel(item.customer);
  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "true" : undefined}
        className={cn(
          "flex w-full flex-col gap-1 px-3.5 py-3 text-left transition-colors outline-none focus-visible:bg-accent/60",
          active ? "bg-accent" : "hover:bg-accent/50",
        )}
      >
        <div className="flex items-center gap-2">
          {unread ? (
            <span
              className="size-2 shrink-0 rounded-full bg-primary"
              aria-label="Unread"
            />
          ) : null}
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm",
              unread ? "font-semibold" : "font-medium",
            )}
            title={name}
          >
            {name}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {item.lastMessageAt
              ? formatRelativeTime(item.lastMessageAt)
              : formatRelativeTime(item.createdAt)}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={status.tone} className="shrink-0">
            {status.label}
          </Badge>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {item.lastMessagePreview ?? "No messages yet"}
          </span>
        </div>
      </button>
    </li>
  );
}

function ListSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-3.5">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="flex flex-col gap-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      ))}
    </div>
  );
}

function ListError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="text-sm text-muted-foreground">
        Couldn&apos;t load conversations.
      </p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function EmptyList({ filtered }: { filtered: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-muted-foreground">
      <MessagesSquare className="size-8 opacity-40" aria-hidden />
      <p className="text-sm">
        {filtered
          ? "No conversations match these filters."
          : "No conversations yet. They'll show up here once customers start chatting."}
      </p>
    </div>
  );
}
