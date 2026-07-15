"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { FileUp, PackageOpen, Plus } from "lucide-react";
import { toast } from "sonner";

import { ArchiveDialog } from "@/components/products/archive-dialog";
import { BulkBar } from "@/components/products/bulk-bar";
import { CatalogNav } from "@/components/products/catalog-nav";
import { CsvImportDialog } from "@/components/products/csv-import-dialog";
import {
  EMPTY_FILTERS,
  ProductsToolbar,
  type ProductFilters,
} from "@/components/products/products-toolbar";
import { ProductsTable } from "@/components/products/products-table";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { listBrands, listCategories, listProductTags } from "@/lib/catalog";
import { flattenTree } from "@/lib/catalog-tree";
import {
  listProducts,
  setProductStatus,
  type AdminProduct,
  type ProductSort,
  type ProductStatus,
  type SortDir,
} from "@/lib/products";
import { useDebouncedValue } from "@/lib/use-debounced-value";

const PAGE_SIZES = [10, 20, 50] as const;

export function ProductsClient() {
  const router = useRouter();
  const queryClient = useQueryClient();

  const [searchInput, setSearchInput] = React.useState("");
  const [filters, setFilters] = React.useState<ProductFilters>(EMPTY_FILTERS);
  const [sort, setSort] = React.useState<ProductSort>("updated");
  const [dir, setDir] = React.useState<SortDir>("desc");
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState<number>(20);
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(new Set());
  const search = useDebouncedValue(searchInput.trim(), 300);

  // Any query change resets pagination and selection.
  React.useEffect(() => {
    setPage(1);
    setSelected(new Set());
  }, [search, filters, sort, dir, pageSize]);

  const listParams = {
    ...(search === "" ? {} : { search }),
    ...(filters.status === "" ? {} : { status: filters.status }),
    ...(filters.categoryId === "" ? {} : { categoryId: filters.categoryId }),
    ...(filters.brandId === "" ? {} : { brandId: filters.brandId }),
    ...(filters.tagId === "" ? {} : { tagId: filters.tagId }),
    ...(filters.stock === "" ? {} : { stock: filters.stock }),
    ...(filters.source === "" ? {} : { source: filters.source }),
    sort,
    dir,
    page,
    pageSize,
  };

  const query = useQuery({
    queryKey: ["products", listParams],
    queryFn: () => listProducts(listParams),
    placeholderData: keepPreviousData,
  });

  const categoriesQuery = useQuery({
    queryKey: ["categories"],
    queryFn: listCategories,
    staleTime: 60_000,
  });
  const brandsQuery = useQuery({
    queryKey: ["brands"],
    queryFn: listBrands,
    staleTime: 60_000,
  });
  const tagsQuery = useQuery({
    queryKey: ["product-tags"],
    queryFn: listProductTags,
    staleTime: 60_000,
  });
  const flatCategories = React.useMemo(
    () => flattenTree(categoriesQuery.data?.tree ?? []),
    [categoriesQuery.data],
  );

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: ProductStatus }) =>
      setProductStatus(id, status),
    onSuccess: async (_data, vars) => {
      toast.success(vars.status === "active" ? "Product activated" : "Product archived");
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not update status");
    },
  });

  const [bulkBusy, setBulkBusy] = React.useState(false);
  async function bulkSetStatus(status: ProductStatus) {
    const ids = [...selected];
    setBulkBusy(true);
    const results = await Promise.allSettled(
      ids.map((id) => setProductStatus(id, status)),
    );
    setBulkBusy(false);
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed === 0) {
      toast.success(
        `${ids.length} ${ids.length === 1 ? "product" : "products"} ${status === "active" ? "activated" : "archived"}`,
      );
    } else {
      toast.error(`${failed} of ${ids.length} failed — the rest were updated`);
    }
    setSelected(new Set());
    await queryClient.invalidateQueries({ queryKey: ["products"] });
  }

  const [archiving, setArchiving] = React.useState<AdminProduct | null>(null);
  const [importOpen, setImportOpen] = React.useState(false);

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);
  const filtersActive =
    search !== "" || Object.values(filters).some((v) => v !== "");
  const isEmptyCatalog =
    query.isSuccess && total === 0 && !filtersActive && page === 1;

  function handleSortChange(column: ProductSort) {
    if (column === sort) {
      setDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSort(column);
      setDir(column === "updated" ? "desc" : "asc");
    }
  }

  function toggleRow(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleAll() {
    setSelected((prev) =>
      items.every((p) => prev.has(p.id))
        ? new Set()
        : new Set(items.map((p) => p.id)),
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Products</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The catalog your agent quotes prices and stock from.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => setImportOpen(true)}>
            <FileUp aria-hidden />
            Import CSV
          </Button>
          <Button
            variant="brand"
            onClick={() => router.push("/products/new" as Route)}
          >
            <Plus aria-hidden />
            Add product
          </Button>
        </div>
      </div>

      <CatalogNav />

      {isEmptyCatalog ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <PackageOpen className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No products yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Add your first product or import your whole catalog from a CSV
                — your agent can only sell what it can see.
              </p>
            </div>
            <div className="mt-2 flex gap-2">
              <Button
                variant="brand"
                onClick={() => router.push("/products/new" as Route)}
              >
                <Plus aria-hidden />
                Add product
              </Button>
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                <FileUp aria-hidden />
                Import CSV
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
          <ProductsToolbar
            searchInput={searchInput}
            onSearchInput={setSearchInput}
            filters={filters}
            onFilters={setFilters}
            categories={flatCategories}
            brands={brandsQuery.data?.items ?? []}
            tags={tagsQuery.data?.items ?? []}
          />

          <BulkBar
            count={selected.size}
            busy={bulkBusy}
            onActivate={() => void bulkSetStatus("active")}
            onArchive={() => void bulkSetStatus("archived")}
            onClear={() => setSelected(new Set())}
          />

          {query.isError ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
                <p className="text-sm text-destructive">
                  {query.error instanceof Error
                    ? query.error.message
                    : "Failed to load products"}
                </p>
                <Button variant="outline" onClick={() => void query.refetch()}>
                  Try again
                </Button>
              </CardContent>
            </Card>
          ) : (
            <>
              <ProductsTable
                data={items}
                isLoading={query.isPending}
                isFetching={query.isFetching}
                filtersActive={filtersActive}
                sort={sort}
                dir={dir}
                onSortChange={handleSortChange}
                selected={selected}
                onToggleRow={toggleRow}
                onToggleAll={toggleAll}
                onArchive={setArchiving}
                onActivate={(product) =>
                  statusMutation.mutate({ id: product.id, status: "active" })
                }
              />

              <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
                <p aria-live="polite">
                  {total === 0
                    ? "No results"
                    : `Showing ${rangeStart}–${rangeEnd} of ${total}`}
                </p>
                <div className="flex items-center gap-2">
                  <Select
                    aria-label="Rows per page"
                    value={String(pageSize)}
                    onChange={(e) => setPageSize(Number(e.target.value))}
                    className="w-28"
                  >
                    {PAGE_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size} / page
                      </option>
                    ))}
                  </Select>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1 || query.isFetching}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </Button>
                  <span className="tabular-nums">
                    {page} / {pageCount}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= pageCount || query.isFetching}
                    onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      <ArchiveDialog
        product={archiving}
        onOpenChange={(open) => {
          if (!open) setArchiving(null);
        }}
      />
      <CsvImportDialog open={importOpen} onOpenChange={setImportOpen} />
    </div>
  );
}
