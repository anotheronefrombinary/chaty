"use client";

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, PackageOpen, Search } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelativeTime } from "@/lib/format";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { cn } from "@/lib/utils";
import { ConnectionBanners } from "./connection-banners";
import { OrderDetail } from "./order-detail";
import {
  formatMoney,
  listOrders,
  orderCustomerLabel,
  orderStatusMeta,
  shortOrderId,
  sourceLabel,
  type OrderListItem,
  type OrderStatus,
} from "./api";

const PAGE_SIZE = 20;

const STATUS_TABS: { value: OrderStatus | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "new", label: "New" },
  { value: "confirmed", label: "Confirmed" },
  { value: "shipped", label: "Shipped" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
];

export function OrdersClient() {
  const searchParams = useSearchParams();
  const [status, setStatus] = React.useState<OrderStatus | "all">("all");
  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);
  const [page, setPage] = React.useState(1);
  // Deep-linkable: /orders?id=<uuid> opens the drawer straight away (the sync
  // deep links and the conversation cross-links land here).
  const [selectedId, setSelectedId] = React.useState<string | null>(
    () => searchParams.get("id"),
  );

  React.useEffect(() => {
    setPage(1);
  }, [status, search]);

  const query = useQuery({
    queryKey: ["orders", status, search, page],
    queryFn: () =>
      listOrders({
        ...(status !== "all" ? { status } : {}),
        ...(search !== "" ? { search } : {}),
        page,
        pageSize: PAGE_SIZE,
      }),
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Orders</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every order your agent captured — track fulfilment and keep Telegram
          and Sheets in sync.
        </p>
      </div>

      <ConnectionBanners />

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

        <div className="relative w-full sm:w-64">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            placeholder="Search name, phone, email, id…"
            className="pl-8"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="Search orders"
          />
        </div>
      </div>

      {/* Table */}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="min-h-[20rem]">
          {query.isPending ? (
            <TableSkeleton />
          ) : query.isError ? (
            <TableError onRetry={() => void query.refetch()} />
          ) : items.length === 0 ? (
            <EmptyState filtered={status !== "all" || search !== ""} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="px-4 py-2.5 font-medium">Order</th>
                    <th className="px-4 py-2.5 font-medium">Customer</th>
                    <th className="px-4 py-2.5 font-medium">Status</th>
                    <th className="hidden px-4 py-2.5 font-medium sm:table-cell">
                      Source
                    </th>
                    <th className="px-4 py-2.5 text-right font-medium">Total</th>
                    <th className="hidden px-4 py-2.5 text-right font-medium md:table-cell">
                      Placed
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <OrderRow
                      key={item.id}
                      item={item}
                      onSelect={() => setSelectedId(item.id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {total > PAGE_SIZE ? (
          <div className="flex items-center justify-between border-t border-border px-4 py-2 text-xs text-muted-foreground">
            <span>
              Page {page} of {totalPages} · {total} orders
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

      {/* Detail drawer */}
      <Dialog
        open={selectedId !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
      >
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Order details</DialogTitle>
          </DialogHeader>
          {selectedId ? (
            <OrderDetail
              orderId={selectedId}
              onChanged={() => void query.refetch()}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function OrderRow({
  item,
  onSelect,
}: {
  item: OrderListItem;
  onSelect: () => void;
}) {
  const status = orderStatusMeta(item.status);
  const name = orderCustomerLabel(item);
  return (
    <tr
      onClick={onSelect}
      tabIndex={0}
      role="button"
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className="cursor-pointer border-b border-border transition-colors last:border-0 outline-none hover:bg-accent/50 focus-visible:bg-accent/60"
    >
      <td className="px-4 py-3">
        <div className="font-mono text-xs font-medium">
          {shortOrderId(item.id)}
        </div>
        <div className="text-xs text-muted-foreground">
          {item.itemCount} item{item.itemCount === 1 ? "" : "s"}
        </div>
      </td>
      <td className="px-4 py-3">
        <div className="max-w-[12rem] truncate" title={name}>
          {name}
        </div>
        {item.phone || item.email ? (
          <div className="max-w-[12rem] truncate text-xs text-muted-foreground">
            {item.phone ?? item.email}
          </div>
        ) : null}
      </td>
      <td className="px-4 py-3">
        <Badge variant={status.tone}>{status.label}</Badge>
      </td>
      <td className="hidden px-4 py-3 text-muted-foreground sm:table-cell">
        {sourceLabel(item.source)}
      </td>
      <td className="px-4 py-3 text-right font-medium tabular-nums">
        {formatMoney(item.total, item.currency)}
      </td>
      <td className="hidden px-4 py-3 text-right text-muted-foreground md:table-cell">
        {item.createdAt ? formatRelativeTime(item.createdAt) : "—"}
      </td>
    </tr>
  );
}

function TableSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-4">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex items-center gap-4">
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-8 flex-1" />
          <Skeleton className="h-8 w-20" />
        </div>
      ))}
    </div>
  );
}

function TableError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
      <p className="text-sm text-muted-foreground">Couldn&apos;t load orders.</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function EmptyState({ filtered }: { filtered: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-16 text-center text-muted-foreground">
      <PackageOpen className="size-8 opacity-40" aria-hidden />
      <p className="text-sm">
        {filtered
          ? "No orders match these filters."
          : "No orders yet. They'll appear here once your agent captures one."}
      </p>
    </div>
  );
}
