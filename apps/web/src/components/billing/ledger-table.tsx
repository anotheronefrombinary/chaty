"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";

import { Badge } from "@/components/ui/badge";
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
  formatCreditDelta,
  formatCredits,
  ledgerReasonMeta,
  type LedgerEntry,
} from "@/lib/billing";
import { cn } from "@/lib/utils";

function formatLedgerDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface LedgerTableProps {
  data: LedgerEntry[];
  isLoading: boolean;
  isFetching: boolean;
}

export function LedgerTable({ data, isLoading, isFetching }: LedgerTableProps) {
  const columns = React.useMemo<ColumnDef<LedgerEntry>[]>(
    () => [
      {
        id: "date",
        header: "Date",
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground">
            {formatLedgerDate(row.original.createdAt)}
          </span>
        ),
      },
      {
        id: "type",
        header: "Type",
        cell: ({ row }) => {
          const meta = ledgerReasonMeta(row.original.reason);
          return <Badge variant={meta.tone}>{meta.label}</Badge>;
        },
      },
      {
        id: "reference",
        header: "Reference",
        cell: ({ row }) => (
          <span
            className="block max-w-52 truncate font-mono text-xs text-muted-foreground"
            title={row.original.ref ?? undefined}
          >
            {row.original.ref ?? "—"}
          </span>
        ),
      },
      {
        id: "change",
        header: "Change",
        cell: ({ row }) => {
          const { delta } = row.original;
          return (
            <span
              className={cn(
                "tabular-nums whitespace-nowrap",
                delta > 0 ? "text-success" : "text-foreground",
              )}
            >
              {formatCreditDelta(delta)}
            </span>
          );
        },
      },
      {
        id: "balance",
        header: "Balance",
        cell: ({ row }) => (
          <span className="tabular-nums whitespace-nowrap font-medium">
            {formatCredits(row.original.balanceAfter)}
          </span>
        ),
      },
    ],
    [],
  );

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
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
            Array.from({ length: 6 }, (_, i) => (
              <TableRow key={`skeleton-${i}`}>
                {columns.map((column, j) => (
                  <TableCell key={column.id ?? j}>
                    <Skeleton className="h-5 w-full max-w-32" />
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
                No credit history yet — your purchases and usage will show up
                here.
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
