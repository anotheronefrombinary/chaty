"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import {
  FileText,
  Globe,
  Loader2,
  MessageCircleQuestionMark,
  RefreshCw,
  Trash2,
  TriangleAlert,
  Type,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  isDocumentBusy,
  type AdminDocument,
  type DocumentType,
} from "@/lib/documents";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";

const TYPE_META: Record<
  DocumentType,
  { label: string; icon: React.ComponentType<{ className?: string }> }
> = {
  url: { label: "Website", icon: Globe },
  pdf: { label: "PDF", icon: FileText },
  text: { label: "Text", icon: Type },
  faq: { label: "FAQ", icon: MessageCircleQuestionMark },
};

function StatusBadge({ doc }: { doc: AdminDocument }) {
  switch (doc.status) {
    case "pending":
      return (
        <Badge variant="secondary">
          <Loader2 className="size-3 animate-spin" aria-hidden />
          Queued
        </Badge>
      );
    case "syncing":
      return (
        <Badge variant="warning">
          <Loader2 className="size-3 animate-spin" aria-hidden />
          Syncing
        </Badge>
      );
    case "synced":
      return <Badge variant="success">Synced</Badge>;
    case "failed":
      return (
        // SPEC §15.2: failure hint as a tooltip on the failed badge.
        <Badge
          variant="destructive"
          title={doc.error ?? "Ingestion failed"}
          className="cursor-help"
        >
          <TriangleAlert className="size-3" aria-hidden />
          Failed
        </Badge>
      );
    default:
      return <Badge variant="outline">{doc.status}</Badge>;
  }
}

interface DocumentsTableProps {
  data: AdminDocument[];
  isLoading: boolean;
  isFetching: boolean;
  /** id of the document whose refresh mutation is in flight (spinner state). */
  refreshingId: string | null;
  onRefresh: (doc: AdminDocument) => void;
  onDelete: (doc: AdminDocument) => void;
}

export function DocumentsTable({
  data,
  isLoading,
  isFetching,
  refreshingId,
  onRefresh,
  onDelete,
}: DocumentsTableProps) {
  const columns = React.useMemo<ColumnDef<AdminDocument>[]>(
    () => [
      {
        id: "source",
        header: "Source",
        cell: ({ row }) => {
          const doc = row.original;
          const Icon = TYPE_META[doc.type]?.icon ?? FileText;
          return (
            <div className="flex min-w-52 items-start gap-2.5">
              <Icon
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <div className="min-w-0">
                <p className="truncate font-medium">
                  {doc.title || doc.sourceUrl || "Untitled"}
                </p>
                {doc.type === "url" && doc.sourceUrl && (
                  <p className="mt-0.5 max-w-72 truncate text-xs text-muted-foreground">
                    {doc.sourceUrl}
                  </p>
                )}
              </div>
            </div>
          );
        },
      },
      {
        id: "type",
        header: "Type",
        cell: ({ row }) => (
          <Badge variant="outline">
            {TYPE_META[row.original.type]?.label ?? row.original.type}
          </Badge>
        ),
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) => <StatusBadge doc={row.original} />,
      },
      {
        id: "chunks",
        header: "Chunks",
        cell: ({ row }) => (
          <span className="tabular-nums">{row.original.chunkCount}</span>
        ),
      },
      {
        id: "lastSynced",
        header: "Last synced",
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground">
            {row.original.lastSyncedAt
              ? formatRelativeTime(row.original.lastSyncedAt)
              : "—"}
          </span>
        ),
      },
      {
        id: "actions",
        header: "",
        cell: ({ row }) => {
          const doc = row.original;
          const name = doc.title || doc.sourceUrl || "document";
          const refreshing = refreshingId === doc.id;
          return (
            <div className="flex justify-end gap-1">
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Refresh ${name}`}
                title="Refresh — re-crawl and re-embed"
                disabled={refreshing || isDocumentBusy(doc)}
                onClick={() => onRefresh(doc)}
              >
                <RefreshCw
                  className={cn(refreshing && "animate-spin")}
                  aria-hidden
                />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Delete ${name}`}
                title="Delete"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => onDelete(doc)}
              >
                <Trash2 aria-hidden />
              </Button>
            </div>
          );
        },
      },
    ],
    [onRefresh, onDelete, refreshingId],
  );

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-card transition-opacity",
        isFetching && !isLoading && "opacity-70",
      )}
    >
      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id} className="hover:bg-transparent">
              {headerGroup.headers.map((header) => (
                <TableHead key={header.id}>
                  {header.isPlaceholder
                    ? null
                    : flexRender(
                        header.column.columnDef.header,
                        header.getContext(),
                      )}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {isLoading ? (
            Array.from({ length: 4 }, (_, i) => (
              <TableRow key={`skeleton-${i}`}>
                {columns.map((column, j) => (
                  <TableCell key={column.id ?? j}>
                    <Skeleton className="h-5 w-full max-w-40" />
                  </TableCell>
                ))}
              </TableRow>
            ))
          ) : table.getRowModel().rows.length === 0 ? (
            <TableRow>
              <TableCell
                colSpan={columns.length}
                className="py-10 text-center text-muted-foreground"
              >
                No documents yet.
              </TableCell>
            </TableRow>
          ) : (
            table.getRowModel().rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
