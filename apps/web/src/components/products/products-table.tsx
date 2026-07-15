"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  CircleCheck,
  ImageOff,
  MoreHorizontal,
  Pencil,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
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
import {
  displayPriceRange,
  stockSummary,
  SOURCE_LABELS,
  type AdminProduct,
  type ProductSort,
  type SortDir,
} from "@/lib/products";
import { cn } from "@/lib/utils";

interface ProductsTableProps {
  data: AdminProduct[];
  isLoading: boolean;
  isFetching: boolean;
  filtersActive: boolean;
  sort: ProductSort;
  dir: SortDir;
  onSortChange: (sort: ProductSort) => void;
  selected: ReadonlySet<string>;
  onToggleRow: (id: string) => void;
  onToggleAll: () => void;
  onArchive: (product: AdminProduct) => void;
  onActivate: (product: AdminProduct) => void;
}

function SortableHeader({
  label,
  column,
  sort,
  dir,
  onSortChange,
}: {
  label: string;
  column: ProductSort;
  sort: ProductSort;
  dir: SortDir;
  onSortChange: (sort: ProductSort) => void;
}) {
  const active = sort === column;
  return (
    <button
      type="button"
      onClick={() => onSortChange(column)}
      aria-label={`Sort by ${label}`}
      aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : undefined}
      className="inline-flex cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      {label}
      {active ? (
        dir === "asc" ? (
          <ArrowUp className="size-3.5" aria-hidden />
        ) : (
          <ArrowDown className="size-3.5" aria-hidden />
        )
      ) : (
        <ChevronsUpDown className="size-3.5 text-muted-foreground" aria-hidden />
      )}
    </button>
  );
}

function StatusBadge({ status }: { status: AdminProduct["status"] }) {
  if (status === "active") return <Badge variant="success">Active</Badge>;
  if (status === "draft") return <Badge variant="warning">Draft</Badge>;
  return <Badge variant="secondary">Archived</Badge>;
}

export function ProductsTable({
  data,
  isLoading,
  isFetching,
  filtersActive,
  sort,
  dir,
  onSortChange,
  selected,
  onToggleRow,
  onToggleAll,
  onArchive,
  onActivate,
}: ProductsTableProps) {
  const router = useRouter();
  const allSelected = data.length > 0 && data.every((p) => selected.has(p.id));
  const someSelected = data.some((p) => selected.has(p.id));

  const columns = React.useMemo<ColumnDef<AdminProduct>[]>(
    () => [
      {
        id: "select",
        header: () => (
          <Checkbox
            aria-label="Select all on this page"
            checked={allSelected}
            indeterminate={!allSelected && someSelected}
            onChange={onToggleAll}
          />
        ),
        cell: ({ row }) => (
          <Checkbox
            aria-label={`Select ${row.original.name}`}
            checked={selected.has(row.original.id)}
            onChange={() => onToggleRow(row.original.id)}
            onClick={(e) => e.stopPropagation()}
          />
        ),
      },
      {
        id: "name",
        header: () => (
          <SortableHeader label="Product" column="name" sort={sort} dir={dir} onSortChange={onSortChange} />
        ),
        cell: ({ row }) => {
          const product = row.original;
          const activeVariants = product.variants.filter((v) => v.active).length;
          return (
            <div
              className={cn(
                "flex min-w-56 items-center gap-3",
                product.status === "archived" && "opacity-60",
              )}
            >
              {product.imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts; next/image needs a domain allowlist
                <img
                  src={product.imageUrl}
                  alt=""
                  className="size-10 shrink-0 rounded-md border border-border object-cover"
                  loading="lazy"
                />
              ) : (
                <span className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground">
                  <ImageOff className="size-4" aria-hidden />
                </span>
              )}
              <div className="min-w-0">
                <p className="truncate font-medium">{product.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {product.brand ? `${product.brand} · ` : ""}
                  <span className="tabular-nums">{activeVariants}</span>{" "}
                  {activeVariants === 1 ? "variant" : "variants"}
                </p>
              </div>
            </div>
          );
        },
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        id: "categories",
        header: "Categories",
        cell: ({ row }) => {
          const links = row.original.categories;
          if (links.length === 0)
            return <span className="text-muted-foreground">—</span>;
          const shown = links.slice(0, 2);
          return (
            <div className="flex max-w-52 flex-wrap gap-1">
              {shown.map((c) => (
                <Badge key={c.id} variant={c.isPrimary ? "brand" : "outline"}>
                  {c.name}
                </Badge>
              ))}
              {links.length > 2 && (
                <Badge variant="outline" className="tabular-nums">
                  +{links.length - 2}
                </Badge>
              )}
            </div>
          );
        },
      },
      {
        id: "price",
        header: () => (
          <SortableHeader label="Price" column="price" sort={sort} dir={dir} onSortChange={onSortChange} />
        ),
        cell: ({ row }) => {
          const { min, max, onSale } = displayPriceRange(row.original);
          return (
            <span className="tabular-nums whitespace-nowrap">
              {formatPriceRange(min, max, row.original.currency)}
              {onSale && (
                <Badge variant="brand" className="ml-1.5">
                  Sale
                </Badge>
              )}
            </span>
          );
        },
      },
      {
        id: "stock",
        header: "Stock",
        cell: ({ row }) => {
          const { label, tone } = stockSummary(row.original);
          return (
            <span
              className={cn(
                "tabular-nums whitespace-nowrap",
                tone === "out" && "text-destructive",
                tone === "muted" && "text-muted-foreground",
              )}
            >
              {label}
            </span>
          );
        },
      },
      {
        id: "source",
        header: "Source",
        cell: ({ row }) => (
          <Badge variant="outline">
            {SOURCE_LABELS[row.original.source] ?? row.original.source}
          </Badge>
        ),
      },
      {
        id: "updated",
        header: () => (
          <SortableHeader label="Updated" column="updated" sort={sort} dir={dir} onSortChange={onSortChange} />
        ),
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
            <div className="text-right" onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={`Actions for ${product.name}`}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <MoreHorizontal className="size-4" aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={() =>
                      router.push(`/products/${product.id}` as Route)
                    }
                  >
                    <Pencil aria-hidden />
                    Edit
                  </DropdownMenuItem>
                  {product.status === "archived" ? (
                    <DropdownMenuItem onSelect={() => onActivate(product)}>
                      <CircleCheck aria-hidden />
                      Restore (set active)
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem
                      onSelect={() => onArchive(product)}
                      className="text-destructive hover:text-destructive [&_svg]:text-destructive"
                    >
                      <Archive aria-hidden />
                      Archive
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    [
      allSelected,
      someSelected,
      selected,
      sort,
      dir,
      onSortChange,
      onToggleRow,
      onToggleAll,
      onArchive,
      onActivate,
      router,
    ],
  );

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    manualFiltering: true,
    manualSorting: true,
  });

  return (
    <div
      className={cn(
        "overflow-x-auto rounded-xl border border-border bg-card transition-opacity",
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
                    : flexRender(header.column.columnDef.header, header.getContext())}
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
                {filtersActive
                  ? "No products match these filters."
                  : "No products on this page."}
              </TableCell>
            </TableRow>
          ) : (
            table.getRowModel().rows.map((row) => (
              <TableRow
                key={row.id}
                className="cursor-pointer"
                onClick={() =>
                  router.push(`/products/${row.original.id}` as Route)
                }
              >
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
