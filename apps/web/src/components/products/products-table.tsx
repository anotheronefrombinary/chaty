"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { Ban, CircleCheck, MoreHorizontal, Pencil } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatPriceRange, formatRelativeTime } from "@/lib/format";
import { variantPriceRange, type AdminProduct } from "@/lib/products";
import { cn } from "@/lib/utils";

interface ProductsTableProps {
  data: AdminProduct[];
  isLoading: boolean;
  isFetching: boolean;
  searchActive: boolean;
  onEdit: (product: AdminProduct) => void;
  onDeactivate: (product: AdminProduct) => void;
  onActivate: (product: AdminProduct) => void;
}

export function ProductsTable({
  data,
  isLoading,
  isFetching,
  searchActive,
  onEdit,
  onDeactivate,
  onActivate,
}: ProductsTableProps) {
  const columns = React.useMemo<ColumnDef<AdminProduct>[]>(
    () => [
      {
        id: "name",
        header: "Product",
        cell: ({ row }) => {
          const product = row.original;
          const meta = [product.brand, product.category]
            .filter(Boolean)
            .join(" · ");
          return (
            <div
              className={cn("min-w-48", !product.active && "opacity-60")}
            >
              <p className="font-medium">{product.name}</p>
              {meta && (
                <p className="mt-0.5 text-xs text-muted-foreground">{meta}</p>
              )}
            </div>
          );
        },
      },
      {
        id: "type",
        header: "Type",
        cell: ({ row }) => (
          <Badge variant="outline" className="capitalize">
            {row.original.productType}
          </Badge>
        ),
      },
      {
        id: "price",
        header: "Price",
        cell: ({ row }) => {
          // Derived from active variants — price_min/max are range-filter
          // columns and are never displayed (SPEC §4).
          const { min, max } = variantPriceRange(row.original);
          return (
            <span className="tabular-nums whitespace-nowrap">
              {formatPriceRange(min, max, row.original.currency)}
            </span>
          );
        },
      },
      {
        id: "variants",
        header: "Variants",
        cell: ({ row }) => (
          <span className="tabular-nums">
            {row.original.variants.filter((variant) => variant.active).length}
          </span>
        ),
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) =>
          row.original.active ? (
            <Badge variant="success">Active</Badge>
          ) : (
            <Badge variant="secondary">Inactive</Badge>
          ),
      },
      {
        id: "updated",
        header: "Updated",
        cell: ({ row }) => (
          <span className="whitespace-nowrap text-muted-foreground">
            {formatRelativeTime(row.original.updatedAt)}
          </span>
        ),
      },
      {
        id: "actions",
        header: "",
        cell: ({ row }) => {
          const product = row.original;
          return (
            <div className="text-right">
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={`Actions for ${product.name}`}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MoreHorizontal className="size-4" aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => onEdit(product)}>
                    <Pencil aria-hidden />
                    Edit
                  </DropdownMenuItem>
                  {product.active ? (
                    <DropdownMenuItem
                      onSelect={() => onDeactivate(product)}
                      className="text-destructive hover:text-destructive [&_svg]:text-destructive"
                    >
                      <Ban aria-hidden />
                      Deactivate
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem onSelect={() => onActivate(product)}>
                      <CircleCheck aria-hidden />
                      Activate
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    [onEdit, onDeactivate],
  );

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualFiltering: true,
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
            Array.from({ length: 5 }, (_, i) => (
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
                {searchActive
                  ? "No products match your search."
                  : "No products on this page."}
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
